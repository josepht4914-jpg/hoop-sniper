import { useEffect, useState } from "react";
import { BrowserRouter, Routes, Route, NavLink, useLocation } from "react-router-dom";
import { ClerkProvider, UserButton } from "@clerk/clerk-react";
import { Analytics } from "@vercel/analytics/react";
import { SpeedInsights } from "@vercel/speed-insights/react";
import { PlayersPage } from "./pages/PlayersPage";
import { PlayerPage } from "./pages/PlayerPage";
import { MatchupExplorer } from "./pages/MatchupExplorer";
import { AdminPage } from "./pages/AdminPage";
import { DashboardPage } from "./pages/DashboardPage";
import { EloPage } from "./pages/EloPage";
import { EloTeamPage } from "./pages/EloTeamPage";
import { UpcomingGamesPage, GameMatchupPage } from "./pages/UpcomingGamesPage";
import { BestBetsPage } from "./pages/BestBetsPage";
import { FeedbackInboxPage } from "./pages/FeedbackInboxPage";
import { LandingPage } from "./pages/LandingPage";
import {
  OnboardingSuccessPage,
  OnboardingCancelPage,
} from "./pages/OnboardingPages";
import { ThemeProvider, useTheme } from "./hooks/useTheme";
import { AuthGate } from "./components/AuthGate";
import { Logo } from "./components/Logo";
import { FeedbackWidget } from "./components/FeedbackWidget";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useIsAdmin } from "./hooks/useIsAdmin";

interface NavLinkSpec {
  to: string;
  label: string;
  end?: boolean;
  // adminOnly = hidden from nav for non-admins AND a guard redirects
  // any non-admin who types the URL directly. Cosmetic on the
  // frontend; the backend route is independently enforced.
  adminOnly?: boolean;
}

const NAV_LINKS: NavLinkSpec[] = [
  { to: "/dashboard", label: "Dashboard" },
  { to: "/best-bets", label: "Best Bets" },
  { to: "/elo", label: "ELO" },
  { to: "/upcoming", label: "Upcoming" },
  { to: "/players", label: "Players" },
  { to: "/matchups", label: "Matchups" },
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
  useEffect(() => {
    setOpen(false);
  }, [location.pathname]);
  // Filter out admin-only links for non-admin users. The actual
  // route protection is handled by AdminRouteGuard below — this is
  // just the visible nav surface.
  const visibleLinks = NAV_LINKS.filter((l) => !l.adminOnly || isAdmin);
  return (
    <nav className="lfg-nav" aria-label="Primary">
      <NavLink to="/dashboard" className="lfg-nav-brand" aria-label="Hoop Sniper home">
        <Logo size={26} />
        <span>Hoop Sniper</span>
      </NavLink>
      <button
        type="button"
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
          <NavLink
            key={l.to}
            to={l.to}
            end={l.end}
            className={({ isActive }) => `lfg-nav-link${isActive ? " is-active" : ""}`}
          >
            {l.label}
          </NavLink>
        ))}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}>
        <ThemeToggle />
        <UserButton afterSignOutUrl="/" />
      </div>
    </nav>
  );
}

// Wrap admin-only routes so a non-admin who types /admin or
// /feedback into the URL bar gets bounced back to the dashboard.
// Backend routes are independently gated; this is just the UX layer
// to avoid showing them an error page or a blank protected screen.
function AdminRouteGuard({ children }: { children: React.ReactNode }) {
  const isAdmin = useIsAdmin();
  if (!isAdmin) {
    return (
      <div className="dash-empty" style={{ marginTop: "2rem" }}>
        <h3>Not available</h3>
        <p>This area is only visible to operators of the site.</p>
      </div>
    );
  }
  return <>{children}</>;
}

function AppShell() {
  return (
    <>
      <a href="#main" className="lfg-skip-link">
        Skip to main content
      </a>
      <div style={{ minHeight: "100vh", display: "flex", flexDirection: "column" }}>
        <PrimaryNav />

        <main
          id="main"
          className="lfg-main"
          style={{
            flex: 1,
            padding: "clamp(1.25rem, 3vw, 2rem) clamp(1rem, 3vw, 2rem)",
            maxWidth: 1400,
            width: "100%",
            margin: "0 auto",
          }}
        >
          <Routes>
            <Route path="/dashboard" element={<DashboardPage />} />
            <Route path="/elo" element={<EloPage />} />
            <Route path="/elo/:teamId" element={<EloTeamPage />} />
            <Route path="/best-bets" element={<BestBetsPage />} />
            <Route path="/upcoming" element={<UpcomingGamesPage />} />
            <Route path="/games/:id" element={<GameMatchupPage />} />
            <Route path="/players" element={<PlayersPage />} />
            <Route path="/players/:id" element={<PlayerPage />} />
            <Route path="/matchups" element={<MatchupExplorer />} />
            <Route
              path="/admin"
              element={
                <AdminRouteGuard>
                  <AdminPage />
                </AdminRouteGuard>
              }
            />
            <Route
              path="/feedback"
              element={
                <AdminRouteGuard>
                  <FeedbackInboxPage />
                </AdminRouteGuard>
              }
            />
          </Routes>
        </main>

        <footer className="lfg-footer">
          <span className="lfg-footer-brand">Hoop Sniper</span>
          <span className="lfg-footer-disclaimer">
            NBA prop projections and best-bet curation. For informational and
            educational use only — not betting advice.
          </span>
        </footer>
      </div>
      {/* Floating feedback button — fixed position, every authed page. */}
      <FeedbackWidget />
    </>
  );
}

// Routing matrix:
//   /                       — landing page (signed-in users with access redirect to /dashboard)
//   /onboarding/success     — Stripe Checkout return on success
//   /onboarding/cancel      — Stripe Checkout return on cancel
//   /dashboard, /best-bets, etc — gated app shell (auth + subscription required)
function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<LandingPage />} />
      <Route path="/onboarding/success" element={<OnboardingSuccessPage />} />
      <Route path="/onboarding/cancel" element={<OnboardingCancelPage />} />
      <Route path="/*" element={<AppShell />} />
    </Routes>
  );
}

export function App() {
  const publishableKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;
  if (!publishableKey) {
    return (
      <div style={{ padding: "2rem", fontFamily: "system-ui" }}>
        <h1>Configuration error</h1>
        <p>VITE_CLERK_PUBLISHABLE_KEY is not set. Add it to your .env.local file.</p>
      </div>
    );
  }
  return (
    <ClerkProvider
      publishableKey={publishableKey}
      // Force the Clerk hosted modals to render with strong dark-on-
      // light contrast. The default Clerk theme inherits the parent
      // page's dark background but ships placeholder/label text in a
      // very low-contrast gray that's invisible against #0d1117. Lock
      // the modal surface to white + near-black text so signup/login
      // is always readable regardless of site theme.
      appearance={{
        variables: {
          colorBackground: "#ffffff",
          colorText: "#0f172a",
          colorTextSecondary: "#334155",
          colorInputBackground: "#ffffff",
          colorInputText: "#0f172a",
          colorPrimary: "#2563eb",
        },
        elements: {
          // Boost specifically the parts the user reported as invisible:
          // the input field's placeholder + the field label above it.
          formFieldLabel: { color: "#0f172a", fontWeight: 600 },
          formFieldInput: {
            color: "#0f172a",
            backgroundColor: "#ffffff",
            border: "1px solid #cbd5e1",
          },
          formFieldInputShowPasswordButton: { color: "#334155" },
          identityPreviewText: { color: "#0f172a" },
          formHeaderTitle: { color: "#0f172a" },
          formHeaderSubtitle: { color: "#475569" },
          dividerText: { color: "#475569" },
          footerActionText: { color: "#475569" },
          footerActionLink: { color: "#2563eb", fontWeight: 600 },
        },
      }}
    >
      <ThemeProvider>
        <BrowserRouter>
          {/* ErrorBoundary catches any thrown render exception and
              shows a recovery screen instead of a blank white page.
              Wraps inside the providers so the fallback can still
              read theme variables, but outside AuthGate so an
              error in the gate (or its children) is recoverable. */}
          <ErrorBoundary>
            <AuthGate>
              <AppRoutes />
            </AuthGate>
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
    </ClerkProvider>
  );
}
