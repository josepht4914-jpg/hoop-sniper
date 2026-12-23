import { useCallback, useEffect, useMemo, useState } from "react";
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
  return useBoardFeed(useSlateLoader(fetchBoardGames, now), 500, true);
}

export function useBestBetsFeed(now: Date) {
  return useBoardFeed(useSlateLoader(fetchBestBets, now));
}

// A changed loader immediately hides yesterday's rows and invalidates
// pending results. Stable identity within a day avoids per-minute polling.
function useSlateLoader<T>(load: () => Promise<T>, now: Date) {
  const day = centralSlateDay(now);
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
      if (active) setFeed({ status: "loading", delayed: true });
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
  }, [attempt, load, delayMs]);

  const retry = useCallback(() => {
    // Preserve a mounted backup through retries. A healthy result still
    // replaces it; retrying a failed primary must not hide working scores.
    setResult(prev => prev?.load === load && prev.feed.status === "unavailable" && preserveDelayedOnRetry
      ? { load, feed: { status: "loading", delayed: true } } : undefined);
    setAttempt((n) => n + 1);
  }, [load, preserveDelayedOnRetry]);
  return { ...feed, retry };
}
