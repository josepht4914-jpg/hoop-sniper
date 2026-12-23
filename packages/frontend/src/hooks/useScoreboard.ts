import { useEffect, useState } from "react";
import { useMinuteClock } from "./useMinuteClock";
import { DayOffset, loadScoreboard, scoreboardDay } from "../lib/espnScoreboard";

// Both the home page and the full scoreboard keep cached results
// only while they belong to the requested Eastern calendar day.
export function useScoreboard(offset: DayOffset) {
  const day = scoreboardDay(useMinuteClock(), offset);
  const [attempt, setAttempt] = useState(0);
  const [board, setBoard] = useState<Awaited<ReturnType<typeof loadScoreboard>>>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setFailed(false);
    let controller: AbortController;
    let timer: number;
    async function update() {
      controller = new AbortController();
      // Include function startup and network transit on top of the provider deadline.
      const timeout = window.setTimeout(() => controller.abort(), 8000);
      try {
        const result = await loadScoreboard(controller.signal, offset);
        if (active) {
          setBoard(result);
          setFailed(false);
        }
      } catch {
        if (active) {
          setBoard(prev => prev?.day === scoreboardDay(new Date(), offset) ? prev : undefined);
          setFailed(true);
        }
      } finally {
        window.clearTimeout(timeout);
        if (active) timer = window.setTimeout(update, 60_000);
      }
    }
    void update();
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [offset, day, attempt]);

  // Hide the previous slate on the first render after Eastern midnight.
  return { board: board?.day === day ? board : undefined, failed, retry: () => setAttempt(n => n + 1) };
}
