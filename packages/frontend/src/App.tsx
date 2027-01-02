import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { BrowserRouter, Routes, Route, NavLink, Link, useLocation } from "react-router-dom";
import { Analytics } from "@vercel/analytics/react";
import { SpeedInsights } from "@vercel/speed-insights/react";
import { ThemeProvider, useTheme } from "./hooks/useTheme";
import { NavigationHistory, SkipLink } from "./components/NavigationHistory";
import { Logo } from "./components/Logo";
import { FeedbackWidget } from "./components/FeedbackWidget";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useIsAdmin } from "./hooks/useIsAdmin";

// The three small entry pages can paint without another network round trip.
// Keep charts, game details, admin and other large views split by route.
import { LandingPage } from "./pages/LandingPage";
import { PlayersPage } from "./pages/PlayersPage";
import { ProjectionsPage } from "./pages/ProjectionsPage";
// PlayersPage already imports the directory, including the shared roster view.
import { NbaRosterPage } from "./components/NbaDirectory";
const NbaPlayerPage = lazy(() =>
  import("./pages/NbaPlayerPage").then((m) => ({ default: m.NbaPlayerPage })),
);
const NbaGamePage = lazy(() =>
  import("./pages/NbaGamePage").then((m) => ({ default: m.NbaGamePage })),
);
const PlayerPage = lazy(() =>
  import("./pages/PlayerPage").then((m) => ({ default: m.PlayerPage })),
);
const MatchupExplorer = lazy(() =>
  import("./pages/MatchupExplorer").then((m) => ({ default: m.MatchupExplorer })),
);
const ModelReviewPage = lazy(() => import("./pages/ModelReviewPage"));
const AccuracyPage = lazy(() =>
  import("./pages/AccuracyPage").then((m) => ({ default: m.AccuracyPage })),
);
const AdminPage = lazy(() =>
  import("./pages/AdminPage").then((m) => ({ default: m.AdminPage })),
);
const DashboardPage = lazy(() =>
  import("./pages/DashboardPage").then((m) => ({ default: m.DashboardPage })),
);
const EloPage = lazy(() =>
  import("./pages/EloPage").then((m) => ({ default: m.EloPage })),
);
const EloTeamPage = lazy(() =>
  import("./pages/EloTeamPage").then((m) => ({ default: m.EloTeamPage })),
);
const UpcomingGamesPage = lazy(() =>
  import("./pages/UpcomingGamesPage").then((m) => ({ default: m.UpcomingGamesPage })),
);
const GameMatchupPage = lazy(() =>
  import("./pages/UpcomingGamesPage").then((m) => ({ default: m.GameMatchupPage })),
);
const BestBetsPage = lazy(() =>
  import("./pages/BestBetsPage").then((m) => ({ default: m.BestBetsPage })),
);
const FeedbackInboxPage = lazy(() =>
  import("./pages/FeedbackInboxPage").then((m) => ({ default: m.FeedbackInboxPage })),
);

function RouteFallback() {
  return (
    <div className="dash-empty" style={{ marginTop: "2rem" }} aria-busy="true">
      <p>Loading…</p>
    </div>
  );
}

interface NavLinkSpec {
  to: string;
  label: string;
  // adminOnly = hidden from nav unless the operator token is present.
  // Cosmetic on the frontend; the backend route is independently
  // enforced via x-admin-token.
  adminOnly?: boolean;
}

const NAV_LINKS: NavLinkSpec[] = [
  { to: "/dashboard", label: "Dashboard" },
  { to: "/projections", label: "Projections" },
  { to: "/upcoming", label: "Schedule" },
  { to: "/players", label: "Players" },
  { to: "/matchups", label: "Matchups" },
  { to: "/elo", label: "Team Elo" },
  { to: "/best-bets", label: "Best Bets" },
  { to: "/accuracy", label: "Accuracy" },
  { to: "/admin", label: "Admin", adminOnly: true },
  { to: "/feedback", label: "Feedback", adminOnly: true },
];

function ThemeToggle() {
  const { theme, toggle } = useTheme();
  const isDark = theme === "dark";
  return (
    <button
      type="button"
      onClick={toggle}
      className="lfg-theme-toggle"
      aria-label={`Switch to ${isDark ? "light" : "dark"} mode`}
      title={`Switch to ${isDark ? "light" : "dark"} mode`}
    >
      <span className="lfg-theme-toggle-icon" aria-hidden>
        {isDark ? "☀" : "☾"}
      </span>
      <span style={{ letterSpacing: 0.2 }}>{isDark ? "Light" : "Dark"}</span>
    </button>
  );
}

function PrimaryNav() {
  const [open, setOpen] = useState(false);
  const location = useLocation();
  const isAdmin = useIsAdmin();
  const path = location.pathname;
  const section = /^\/(?:nba\/)?games\//.test(path) ? "/upcoming"
    : /^\/nba\/(players|rosters)\//.test(path) ? "/players"
    : path === "/intelligence" ? "/accuracy" : "/" + path.split("/")[1];
  const menu = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        menu.current?.focus();
      }
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [open]);
  useEffect(() => {
    setOpen(false);
  }, [location.pathname]);
  // Filter out admin-only links unless the operator token is present.
  // The actual protection is the backend token check — this is just
  // the visible nav surface.
  const visibleLinks = NAV_LINKS.filter((l) => !l.adminOnly || isAdmin);
  return (
    <nav className={"lfg-nav" + (isAdmin ? " with-operator" : "")} aria-label="Primary"
      onBlur={event => {
        if (open && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}>
      <NavLink to="/" className="lfg-nav-brand" aria-label="Hoop Sniper home">
        <Logo size={26} />
        <span>Hoop Sniper</span>
      </NavLink>
      <button
        type="button"
        ref={menu}
        className="lfg-nav-toggle"
        aria-expanded={open}
        aria-controls="lfg-nav-links"
        aria-label={open ? "Close navigation" : "Open navigation"}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? "✕" : "☰"}
      </button>
      <div id="lfg-nav-links" className={`lfg-nav-links${open ? " is-open" : ""}`}>
        {visibleLinks.map((l) => (
          <Link
            key={l.to}
            to={l.to}
            aria-current={section === l.to ? (path === l.to ? "page" : "location") : undefined}
            onClick={() => setOpen(false)}
            className={`lfg-nav-link${section === l.to ? " is-active" : ""}`}
          >
            {l.label}
          </Link>
        ))}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}>
        <ThemeToggle />
      </div>
    </nav>
  );
}

function AppShell() {
  return (
    <>
      <SkipLink target="main">Skip to main content</SkipLink>
      <div style={{ minHeight: "100vh", display: "flex", flexDirection: "column" }}>
        <PrimaryNav />

        <main
          id="main"
          tabIndex={-1}
          className="lfg-main"
          style={{
            scrollMarginTop: "6rem",
            flex: 1,
            padding: "clamp(1.25rem, 3vw, 2rem) clamp(1rem, 3vw, 2rem)",
            maxWidth: 1400,
            width: "100%",
            margin: "0 auto",
          }}
        >
          <Suspense fallback={<RouteFallback />}>
            <Routes>
              <Route path="/dashboard" element={<DashboardPage />} />
              <Route path="/elo" element={<EloPage />} />
              <Route path="/elo/:teamId" element={<EloTeamPage />} />
              <Route path="/projections" element={<ProjectionsPage />} />
              <Route path="/best-bets" element={<BestBetsPage />} />
              <Route path="/upcoming" element={<UpcomingGamesPage />} />
              <Route path="/games/:id" element={<GameMatchupPage />} />
              <Route path="/players" element={<PlayersPage />} />
              <Route path="/players/:id" element={<PlayerPage />} />
              <Route path="/nba/games/:id" element={<NbaGamePage />} />
              <Route path="/nba/players/:id" element={<NbaPlayerPage />} />
              <Route path="/nba/rosters/:id" element={<NbaRosterPage />} />
              <Route path="/matchups" element={<MatchupExplorer />} />
              <Route path="/intelligence" element={<ModelReviewPage />} />
              <Route path="/accuracy" element={<AccuracyPage />} />
              <Route path="/admin" element={<AdminPage />} />
              <Route path="/feedback" element={<FeedbackInboxPage />} />
              <Route
                path="*"
                element={
                  <div className="dash-empty" style={{ marginTop: "2rem" }}>
                    <h3>Page not found</h3>
                    <p>That page doesn&apos;t exist. Try the <Link to="/dashboard">Dashboard</Link>.</p>
                  </div>
                }
              />
            </Routes>
          </Suspense>
        </main>

        <footer className="lfg-footer">
          <span className="lfg-footer-brand">Hoop Sniper</span>
          <span className="lfg-footer-disclaimer">
            NBA scores, player projections and matchup stats. Free for everyone.
            For informational and educational use only — not betting advice.
          </span>
        </footer>
      </div>
      {/* Floating feedback button — fixed position, every page. */}
      <FeedbackWidget />
    </>
  );
}

// Routing matrix:
//   /              — landing page
//   everything else — the app shell. The whole site is free: no
//   sign-in, no subscription, no gates.
function AppRoutes() {
  return (
    <Routes>
      <Route
        path="/"
        element={
          <Suspense fallback={<RouteFallback />}>
            <LandingPage />
          </Suspense>
        }
      />
      <Route path="/*" element={<AppShell />} />
    </Routes>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <BrowserRouter>
        {/* ErrorBoundary catches any thrown render exception and
            shows a recovery screen instead of a blank white page. */}
        <ErrorBoundary>
          <NavigationHistory><AppRoutes /></NavigationHistory>
        </ErrorBoundary>
        {/* Vercel Analytics — auto pageviews + custom events via
            src/lib/analytics.ts. No-op outside Vercel (local dev /
            non-Vercel hosts) so the dashboard stays clean. */}
        <Analytics />
        {/* Vercel Speed Insights — real-user Core Web Vitals (LCP,
            CLS, INP) reported to the project's Speed Insights tab.
            Same no-op-outside-Vercel behavior. */}
        <SpeedInsights />
      </BrowserRouter>
    </ThemeProvider>
  );
}
