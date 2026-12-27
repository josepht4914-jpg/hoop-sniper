import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useNavigationType, type LinkProps, type Path } from "react-router-dom";

type Entry = {
  path: Path;
  parent?: { path: Path; steps: number };
  filters: Map<string, unknown>;
};
const CurrentEntry = createContext<Entry | undefined>(undefined);

// Remember only routes observed in this tab. A pasted URL, new tab or
// reload has no known parent and must use the link's explicit fallback.
export function NavigationHistory({ children }: { children: ReactNode }) {
  const location = useLocation();
  const action = useNavigationType();
  const entries = useRef(new Map<string, Entry>());
  const active = useRef<Entry>();
  const entry = useMemo<Entry>(() => {
    const saved = entries.current.get(location.key);
    if (saved) return saved;
    const { pathname, search, hash } = location;
    const previous = active.current;
    let parent: Entry["parent"];
    if (previous && action === "PUSH") {
      if (previous.path.pathname !== pathname) parent = { path: previous.path, steps: 1 };
      // Changing games within a review keeps the same return destination.
      else if (previous.parent) parent = { path: previous.parent.path, steps: previous.parent.steps + 1 };
    } else if (action === "REPLACE") {
      parent = previous?.parent;
    }
    return { path: { pathname, search, hash }, parent, filters: new Map() };
  }, [location, action]);

  useLayoutEffect(() => {
    const previous = active.current;
    active.current = entry;
    const visited = entries.current;
    visited.set(location.key, entry);
    if (visited.size > 100) visited.delete(visited.keys().next().value!);
    if (action === "PUSH" && previous?.path.pathname !== location.pathname && !location.hash) {
      window.scrollTo(0, 0);
    }
  }, [action, entry, location]);
  return <CurrentEntry.Provider value={entry}>{children}</CurrentEntry.Provider>;
}

// Keep local filters out of URLs, analytics and persistent storage. Each
// browser entry has its own values even when the URL is identical.
export function useViewState<T>(name: string, initial: T) {
  const entry = useContext(CurrentEntry);
  const read = () => entry?.filters.has(name) ? entry.filters.get(name) as T : initial;
  const [state, setState] = useState<T>(read);
  const [scope, setScope] = useState({ entry, name });
  // A query-only Back or Forward can reuse the same mounted component.
  if (scope.entry !== entry || scope.name !== name) {
    setScope({ entry, name });
    setState(read);
  }
  useLayoutEffect(() => { entry?.filters.set(name, state); }, [entry, name, state]);
  return [state, setState] as const;
}

// Native hash jumps create a browser entry without a router key, which
// would break the next detail page’s return link and reset the filters.
export function SkipLink({ target, children }: { target: string; children: ReactNode }) {
  return <a className="lfg-skip-link" href={"#" + target} onClick={event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const content = document.getElementById(target);
    if (!content) return;
    event.preventDefault();
    content.focus({ preventScroll: true });
    content.scrollIntoView?.({ block: "start" });
  }}>{children}</a>;
}

const destinations: Record<string, string> = {
  "/": "Scoreboard", "/dashboard": "Dashboard", "/upcoming": "NBA schedule",
  "/matchups": "Matchups", "/players": "Players", "/projections": "Projections", "/elo": "Team Elo",
  "/best-bets": "Best Bets", "/accuracy": "Forecast accuracy", "/intelligence": "Game review",
};
function label(path: string) {
  if (path.startsWith("/nba/games/")) return "Game details";
  if (path.startsWith("/nba/rosters/")) return "Roster";
  if (path.startsWith("/nba/players/")) return "Player stats";
  if (path.startsWith("/elo/")) return "Team ratings";
  return destinations[path] ?? "Back";
}

export function BackLink({ to, children, ...props }: Omit<LinkProps, "onClick" | "target">) {
  const parent = useContext(CurrentEntry)?.parent;
  const navigate = useNavigate();
  if (!parent) return <Link to={to} {...props}>{children}</Link>;
  return (
    <Link to={parent.path} {...props} onClick={event => {
      // Preserve native new-tab gestures and a real destination for copying.
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      navigate(-parent.steps);
    }}>
      ← {label(parent.path.pathname)}
    </Link>
  );
}
