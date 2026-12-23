import { useEffect, useState } from "react";

// Schedule on actual minute boundaries, not a minute after mount. Ensure a
// suspended/background tab catches up when the user returns to the page.
export function useMinuteClock() {
  const [time, setTime] = useState(() => new Date());
  useEffect(() => {
    let timer: number;
    function tick() {
      window.clearTimeout(timer);
      const now = new Date();
      setTime(now);
      timer = window.setTimeout(tick, 60_000 - (now.getTime() % 60_000));
    }
    tick();
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
  return time;
}
