// Feedback inbox — operator-only view of submissions from the
// floating widget. Reads from GET /api/feedback (gated by the shared
// ADMIN_TOKEN, sent as x-admin-token) and lets you mark items
// resolved with an optional note.
//
// Filter tabs:
//   Open      — unresolved only (default; the inbox view)
//   Resolved  — already-handled items
//   All       — everything

import { Link } from "react-router-dom";
import { useIsAdmin } from "../hooks/useIsAdmin";
import { useEffect, useRef, useState } from "react";
import { apiTimeout, getAdminToken } from "../api";
import { DocumentHead } from "../components/DocumentHead";

interface FeedbackRow {
  id: string;
  userId: string | null;
  email: string | null;
  category: string;
  rating: number | null;
  message: string;
  pageUrl: string | null;
  userAgent: string | null;
  resolvedAt: string | null;
  resolvedNote: string | null;
  createdAt: string;
}

type Filter = "open" | "resolved" | "all";

const CATEGORY_META: Record<string, { label: string; color: string }> = {
  love: { label: "Love it", color: "var(--app-pos)" },
  bug: { label: "Bug", color: "var(--app-neg)" },
  idea: { label: "Idea", color: "var(--app-accent)" },
  confusion: { label: "Confused", color: "var(--app-warn)" },
  other: { label: "Other", color: "var(--app-text-3)" },
};

export function FeedbackInboxPage() {
  if (!useIsAdmin()) {
    return (
      <div className="fbinbox">
        <DocumentHead title="Feedback Inbox" description="Operator access required." canonical="/feedback" />
        <h1 className="lfg-page-title">Feedback Inbox</h1>
        <p>Operator access is required to view submissions.</p>
        <Link to="/admin" className="lfg-btn">Open operator console</Link>
      </div>
    );
  }
  return <OperatorInbox />;
}

function OperatorInbox() {
  const revision = useRef(0);
  const [rows, setRows] = useState<FeedbackRow[]>([]);
  const [filter, setFilter] = useState<Filter>("open");
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  async function load() {
    const current = ++revision.current;
    setLoading(true);
    setRows([]);
    setErr(null);
    try {
      const res = await fetch(
        `${import.meta.env.VITE_API_URL ?? ""}/api/feedback?resolved=${filter}&limit=100`,
        { headers: { "x-admin-token": getAdminToken() ?? "" }, signal: apiTimeout(12_000) },
      );
      if (res.status >= 500) throw new Error("Inbox temporarily unavailable.");
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const data = await res.json();
      if (!Array.isArray(data?.data) || !data.data.every((row: FeedbackRow) =>
        !!row && typeof row.id === "string" && typeof row.message === "string" &&
        typeof row.category === "string" && typeof row.createdAt === "string" && Number.isFinite(Date.parse(row.createdAt)) &&
        [row.email, row.resolvedNote, row.pageUrl].every(v => v == null || typeof v === "string") &&
        (row.rating == null || (Number.isInteger(row.rating) && row.rating >= 1 && row.rating <= 5)))) {
        throw new Error("Inbox temporarily unavailable.");
      }
      if (current === revision.current) setRows(data.data);
    } catch (caughtErr) {
      if (current === revision.current) setErr((caughtErr as Error).message);
    } finally {
      if (current === revision.current) setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    return () => { ++revision.current; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter]);

  async function resolve(id: string) {
    const originalRevision = revision.current;
    const note = window.prompt("Disposition note (optional):");
    if (note === null) return; // user cancelled
    try {
      const res = await fetch(
        `${import.meta.env.VITE_API_URL ?? ""}/api/feedback/${id}/resolve`,
        {
          method: "POST",
          signal: apiTimeout(12_000),
          headers: {
            "x-admin-token": getAdminToken() ?? "",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ note: note || undefined }),
        },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (originalRevision === revision.current) await load();
    } catch (caughtErr) {
      // eslint-disable-next-line no-alert
      alert(`Failed to resolve: ${(caughtErr as Error).message}`);
    }
  }

  const counts = {
    total: rows.length,
    bug: rows.filter((r) => r.category === "bug").length,
    idea: rows.filter((r) => r.category === "idea").length,
  };

  return (
    <div className="fbinbox">
      <DocumentHead
        title="Feedback Inbox"
        description="Review and resolve user feedback submissions."
        canonical="/feedback"
      />

      <header className="fbinbox-head">
        <div>
          <div className="lfg-page-eyebrow">Operator</div>
          <h1 className="lfg-page-title">Feedback Inbox</h1>
          <p className="lfg-page-lead">
            Submissions from the in-app feedback widget. Mark items resolved
            once you&apos;ve addressed them.
          </p>
        </div>
        <button
          type="button"
          onClick={load}
          disabled={loading}
          aria-busy={loading}
          className="lfg-btn"
        >
          ↻ {loading ? "Refreshing" : "Refresh"}
        </button>
      </header>

      <div className="fbinbox-tabs" role="tablist">
        {(["open", "resolved", "all"] as const).map((f) => (
          <button
            key={f}
            role="tab"
            aria-selected={filter === f}
            className={`fbinbox-tab ${filter === f ? "is-active" : ""}`}
            onClick={() => setFilter(f)}
          >
            {f === "open" ? "Open" : f === "resolved" ? "Resolved" : "All"}
          </button>
        ))}
        {!err && !loading && <span className="fbinbox-counts">
          {counts.total} total
          {counts.bug > 0 ? ` · ${counts.bug} 🐛` : ""}
          {counts.idea > 0 ? ` · ${counts.idea} 💡` : ""}
        </span>}
      </div>

      {err ? (
        <div className="lfg-error-banner" role="alert">
          {err}
        </div>
      ) : null}

      {err ? null : loading ? (
        <div className="fbinbox-skel">Loading…</div>
      ) : rows.length === 0 ? (
        <div className="lfg-empty">
          <div className="lfg-empty-title">
            {filter === "open"
              ? "Inbox zero. Nice."
              : filter === "resolved"
                ? "Nothing resolved yet."
                : "No feedback yet."}
          </div>
          <div>
            {filter === "open"
              ? "When users submit via the floating Feedback button, they'll appear here."
              : "Resolved submissions will be archived here."}
          </div>
        </div>
      ) : (
        <div className="fbinbox-list">
          {rows.map((r) => (
            <FeedbackCard key={r.id} row={r} onResolve={resolve} />
          ))}
        </div>
      )}
    </div>
  );
}

function FeedbackCard({
  row,
  onResolve,
}: {
  row: FeedbackRow;
  onResolve: (id: string) => void;
}) {
  const meta = CATEGORY_META[row.category] ?? CATEGORY_META.other;
  const created = new Date(row.createdAt);
  const ago = relativeTime(created);
  return (
    <article className={`fbinbox-card ${row.resolvedAt ? "is-resolved" : ""}`}>
      <header className="fbinbox-card-head">
        <span className="fbinbox-cat" style={{ color: meta.color }}>
          {meta.label}
        </span>
        {row.rating ? (
          <span className="fbinbox-rating" title={`${row.rating} / 5 stars`}>
            {"★".repeat(row.rating)}
            <span className="fbinbox-rating-empty">
              {"★".repeat(5 - row.rating)}
            </span>
          </span>
        ) : null}
        <span className="fbinbox-time" title={created.toLocaleString()}>
          {ago}
        </span>
        {row.resolvedAt ? (
          <span className="fbinbox-pill-resolved">Resolved</span>
        ) : (
          <button
            onClick={() => onResolve(row.id)}
            className="fbinbox-resolve-btn"
            title="Mark resolved"
          >
            ✓ Resolve
          </button>
        )}
      </header>
      <p className="fbinbox-message">{row.message}</p>
      <footer className="fbinbox-card-foot">
        {row.email ? (
          <span className="fbinbox-meta">
            <strong>{row.email}</strong>
            {row.userId ? <span className="fbinbox-meta-tag">subscriber</span> : null}
          </span>
        ) : (
          <span className="fbinbox-meta fbinbox-meta-anon">anonymous</span>
        )}
        {row.pageUrl && /^https?:\/\//i.test(row.pageUrl) ? (
          <a
            href={row.pageUrl}
            target="_blank"
            rel="noreferrer"
            className="fbinbox-link"
            title={row.pageUrl}
          >
            {prettyUrl(row.pageUrl)}
          </a>
        ) : null}
        {row.resolvedNote ? (
          <span className="fbinbox-resolved-note">Note: {row.resolvedNote}</span>
        ) : null}
      </footer>
    </article>
  );
}

function relativeTime(d: Date): string {
  const diffMs = Date.now() - d.getTime();
  const min = Math.floor(diffMs / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  return d.toLocaleDateString();
}

function prettyUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url.slice(0, 50);
  }
}
