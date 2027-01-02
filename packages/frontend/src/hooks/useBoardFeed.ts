import { instant } from "../lib/boardPayload";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { centralSlateDay, fetchBestBets, fetchUpcomingGames } from "../api";

type Feed<T> =
  | { status: "loading"; value?: undefined; delayed?: boolean }
  | { status: "unavailable"; value?: undefined; reason: unknown }
  | { status: "ready"; value: T };

// Use the same request key on both pages so navigating to the full
// schedule reuses the dashboard response and its in-flight request.
export const fetchBoardGames = () => fetchUpcomingGames(30);

// A fast primary avoids a redundant ESPN call; a slow one starts the
// independent scoreboard promptly instead of waiting an extra 1.2 s.
export function useGameBoardFeed(now: Date) {
  const feed = useBoardFeed(useSlateLoader(fetchBoardGames, now), 500, true);
  useVisibleRefresh(feed.value, feed.retry);
  return feed;
}

// Share one refresh policy across the board and picks. Time passing alone
// closes picks locally. Avoid database-backed traffic from unattended tabs.
function useVisibleRefresh(value: unknown, retry: () => void) {
  useEffect(() => {
    if (!value) return;
    let expired = false;
    const refresh = () => {
      if (expired && !document.hidden) {
        expired = false;
        retry();
      }
    };
    const timer = window.setTimeout(() => {
      expired = true;
      refresh();
    }, 15 * 60_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [value, retry]);
}

export function useBestBetsFeed(now: Date) {
  const feed = useBoardFeed(useSlateLoader(fetchBestBets, now), 1200, true);
  useVisibleRefresh(feed.value, feed.retry);
  const value = feed.value;
  const [lastTip, setLastTip] = useState(0);
  const asOf = Math.max(+now, Date.now(), lastTip);
  // The minute clock handles whole-minute tips. For other starts, expire
  // the next group of cards and its share text locally at the exact tip.
  let nextTip = Infinity;
  if (value) {
    for (const picks of [value.data, value.gameBets]) {
      for (const pick of picks) {
        const tip = instant(pick.gameDate);
        if (tip > asOf && tip <= asOf + 86_400_000 && tip < nextTip && tip % 60_000 !== 0) nextTip = tip;
      }
    }
  }
  useEffect(() => {
    if (!Number.isFinite(nextTip)) return;
    const timer = window.setTimeout(() => setLastTip(nextTip), Math.max(0, nextTip - Date.now()));
    return () => window.clearTimeout(timer);
  }, [nextTip]);
  const open = (pick: { gameDate: string; generatedAt?: string; observedAt?: string;
    bookSource: string; isPregame?: boolean; market?: string }) => {
    const generated = instant(pick.generatedAt ?? "");
    const observed = instant(pick.observedAt ?? "");
    return instant(pick.gameDate) > asOf && generated <= asOf &&
      observed <= (pick.market ? generated : asOf) && pick.isPregame !== false &&
      typeof pick.bookSource === "string" && !!pick.bookSource.trim() && pick.bookSource.trim() !== "book" &&
      !/^(unknown|implied)$/i.test(pick.bookSource.trim());
  };
  return { ...feed, value: value && {
    ...value,
    data: value.data.filter(open),
    gameBets: value.gameBets.filter(open),
    lockedProps: value.data.filter(p => !open(p)),
    lockedGames: value.gameBets.filter(p => !open(p)),
  } };
}

// A changed loader immediately hides yesterday's rows and invalidates
// pending results. Stable identity within a day avoids per-minute polling.
function useSlateLoader<T>(load: () => Promise<T>, now: Date) {
  const today = centralSlateDay(now);
  // useMinuteClock runs on visibilitychange. Defer midnight rollover and
  // its requests until a background tab is actually visible.
  const lastVisible = useRef(today);
  const day = typeof document !== "undefined" && document.hidden ? lastVisible.current : today;
  useEffect(() => { lastVisible.current = day; }, [day]);
  return useMemo(() => () => load(), [load, day]);
}

// Each feed can resolve, fail and retry independently. Pass a stable
// module-level function so a render doesn't trigger another request.
export function useBoardFeed<T>(load: () => Promise<T>, delayMs = 1200, preserveDelayedOnRetry = false) {
  const [result, setResult] = useState<{ load: typeof load; feed: Feed<T> }>();
  // A new player, search or page must never show the previous response,
  // even during the render before React runs the cleanup effect.
  const feed: Feed<T> = result?.load === load ? result.feed : { status: "loading" };
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    const setFeed = (next: Feed<T>) => setResult({ load, feed: next });
    const timer = window.setTimeout(() => {
      if (active) setResult(previous => {
        if (preserveDelayedOnRetry && previous?.load === load && previous.feed.status === "ready") return previous;
        return { load, feed: { status: "loading", delayed: true } };
      });
    }, delayMs);
    load().then(
      (value) => {
        window.clearTimeout(timer);
        if (active) setFeed({ status: "ready", value });
      },
      (reason: unknown) => {
        window.clearTimeout(timer);
        if (active) setFeed({ status: "unavailable", reason });
      },
    );
    return () => { active = false; window.clearTimeout(timer); };
  }, [attempt, load, delayMs, preserveDelayedOnRetry]);

  const retry = useCallback(() => {
    // Preserve a mounted backup through retries. A healthy result still
    // replaces it; retrying a failed primary must not hide working scores.
    setResult(prev => {
      if (!preserveDelayedOnRetry || prev?.load !== load) return undefined;
      // Avoid a loading flash when the existing board is still on screen.
      if (prev.feed.status === "ready") return prev;
      return { load, feed: { status: "loading", delayed: true } };
    });
    setAttempt((n) => n + 1);
  }, [load, preserveDelayedOnRetry]);
  return { ...feed, retry };
}
