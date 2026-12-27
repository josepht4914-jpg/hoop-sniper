import { useEffect, useState } from "react";
import { useMinuteClock } from "./useMinuteClock";
import { DayOffset, loadScoreboard, scoreboardDay } from "../lib/espnScoreboard";

type Board = Awaited<ReturnType<typeof loadScoreboard>>;
// Share only the most recent successful check during a quick page change.
// The original timestamp controls both freshness and the next refresh.
let latest: Board | undefined;
function recent(day: string) {
  if (!latest || latest.day !== day) return undefined;
  const age = Date.now() - latest.checked.getTime();
  return age >= 0 && age < 15_000 ? latest : undefined;
}

// Both the home page and the full scoreboard keep cached results
// only while they belong to the requested Eastern calendar day.
export function useScoreboard(offset: DayOffset) {
  const day = scoreboardDay(useMinuteClock(), offset);
  const [attempt, setAttempt] = useState(0);
  const [board, setBoard] = useState<Board | undefined>(() => recent(day));
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setFailed(false);
    let controller: AbortController | undefined;
    let timer: number;
    async function update(kind: "initial" | "retry" | "refresh") {
      if (!active || scoreboardDay(new Date(), offset) !== day) return;
      const request = new AbortController();
      controller = request;
      const timeout = window.setTimeout(() => request.abort(), kind === "retry" ? 4000 : 8000);
      let retry = false;
      try {
        const result = await loadScoreboard(request.signal, offset);
        if (active) {
          latest = result;
          setBoard(result);
          setFailed(false);
        }
      } catch (error) {
        // One short second attempt for a stalled or dropped preload. HTTP
        // errors and failed background refreshes keep the normal interval.
        retry = active && kind === "initial" &&
          (request.signal.aborted || (error instanceof Error &&
            (error.name === "AbortError" || error.name === "NetworkError")));
        if (active && !retry) {
          setBoard(prev => prev?.day === scoreboardDay(new Date(), offset) ? prev : undefined);
          setFailed(true);
        }
      } finally {
        window.clearTimeout(timeout);
        if (active) timer = retry
          ? window.setTimeout(() => void update("retry"), 250)
          : window.setTimeout(() => void update("refresh"), 60_000);
      }
    }
    const cached = attempt === 0 ? recent(day) : undefined;
    if (cached) {
      setBoard(cached);
      const remaining = cached.checked.getTime() + 60_000 - Date.now();
      timer = window.setTimeout(() => void update("refresh"), remaining);
    } else {
      // Let an immediate StrictMode cleanup cancel before taking an early response.
      queueMicrotask(() => void update("initial"));
    }
    return () => {
      active = false;
      controller?.abort();
      window.clearTimeout(timer);
    };
  }, [offset, day, attempt]);

  // Hide the previous slate on the first render after Eastern midnight.
  return { board: board?.day === day ? board : undefined, failed, retry: () => setAttempt(n => n + 1) };
}
