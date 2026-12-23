import { useEffect, useState } from "react";
import { DayOffset, loadScoreboard, scoreboardDay } from "../lib/espnScoreboard";

// Both the home page and the full scoreboard keep cached results
// only while they belong to the requested Eastern calendar day.
export function useScoreboard(offset: DayOffset) {
  const [board, setBoard] = useState<Awaited<ReturnType<typeof loadScoreboard>>>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    let controller: AbortController;
    let timer: number;
    async function update() {
      controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 3500);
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
  }, [offset]);

  return { board, failed };
}
