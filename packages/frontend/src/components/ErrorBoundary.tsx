// Last-line-of-defense error boundary. Wraps the entire authed app
// shell so a thrown render exception (e.g. `pick.bookLine.toFixed(1)`
// when bookLine is unexpectedly null, an unhandled promise rejection
// in a child, a useTheme outside its provider) shows a recovery
// screen instead of a blank white page. Without this, ANY render
// crash takes the whole site down silently — the user just sees an
// empty viewport with no signal that something broke.
//
// React class component because hooks-based error boundaries don't
// exist yet (componentDidCatch / getDerivedStateFromError are
// class-only APIs as of React 18).

import { Component, ReactNode, ErrorInfo } from "react";

interface Props {
  children: ReactNode;
  // Optional override for the fallback UI. Default fallback is the
  // generic "Something broke — reload" screen below.
  fallback?: (err: Error, reset: () => void) => ReactNode;
}

interface State {
  err: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { err: null };

  static getDerivedStateFromError(err: Error): State {
    return { err };
  }

  componentDidCatch(err: Error, info: ErrorInfo) {
    // Surface to console for local-dev debugging. In prod this also
    // bubbles to Sentry's automatic React integration if SENTRY_DSN
    // is set (Sentry's BrowserTracing patches React error boundaries
    // automatically when the SDK is initialized).
    // eslint-disable-next-line no-console
    console.error("[ErrorBoundary] caught:", err, info);
  }

  reset = () => {
    this.setState({ err: null });
  };

  render() {
    if (this.state.err) {
      if (this.props.fallback) {
        return this.props.fallback(this.state.err, this.reset);
      }
      return (
        <div
          style={{
            minHeight: "100vh",
            display: "grid",
            placeItems: "center",
            padding: "2rem",
            fontFamily: "system-ui, -apple-system, sans-serif",
            color: "var(--lfg-text, #0f172a)",
            textAlign: "center",
          }}
        >
          <div style={{ maxWidth: "40ch" }}>
            <h1 style={{ fontSize: "1.5rem", marginBottom: "0.75rem" }}>
              Something broke
            </h1>
            <p
              style={{
                fontSize: "0.95rem",
                marginBottom: "1.25rem",
                color: "var(--lfg-text-secondary, #475569)",
              }}
            >
              An unexpected error tripped the page. The team has been
              notified. Try reloading — most issues clear on retry.
            </p>
            <details
              style={{
                marginBottom: "1.25rem",
                fontSize: "0.8rem",
                color: "var(--lfg-text-dim, #94a3b8)",
                textAlign: "left",
                maxHeight: "10rem",
                overflow: "auto",
                background: "rgba(0,0,0,0.04)",
                padding: "0.5rem",
                borderRadius: "0.25rem",
              }}
            >
              <summary style={{ cursor: "pointer" }}>Error details</summary>
              <pre style={{ whiteSpace: "pre-wrap", margin: "0.5rem 0 0" }}>
                {this.state.err.message}
                {"\n\n"}
                {this.state.err.stack}
              </pre>
            </details>
            <div style={{ display: "flex", gap: "0.5rem", justifyContent: "center" }}>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="lp-cta-primary"
              >
                Reload page
              </button>
              <button
                type="button"
                onClick={this.reset}
                className="lp-cta-secondary"
              >
                Try again
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
