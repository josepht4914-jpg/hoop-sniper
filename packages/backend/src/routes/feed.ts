// Atom 1.0 syndication feed at /feed.xml. Public, served at root so
// RSS readers (Feedly, Inoreader, NetNewsWire, etc.) and aggregator
// platforms (IFTTT, Zapier, news bots) can subscribe.
//
// Why Atom not RSS 2.0? Atom is the modern standard — every reader
// supports it, the spec is unambiguous, and it handles HTML content
// in <content type="html">…</content> without the RSS 2.0 escaping
// hell. Same syndication payoff.
//
// A snapshot may contain archives. Recheck eligibility at the time
// of each response, including requests that share a snapshot read.

import { FastifyInstance } from "fastify";
import { publicBoard } from "../services/bestBets/publicBoard";
import type { BestBet, BestGameBet } from "../services/bestBets/computeBestBets";
import { identifiedBook } from "../services/analytics/marketPair";

const FRONTEND_URL = (process.env.FRONTEND_URL ?? "https://hoopsniper.vercel.app").replace(/\/$/, "");
const FEED_TITLE = "Hoop Sniper — Tonight's NBA Best Bets";
const FEED_SUBTITLE = "Model-vetted NBA prop picks and game lines, refreshed daily.";

export async function feedRoutes(app: FastifyInstance): Promise<void> {
  app.get("/feed.xml", async (_req, reply) => {
    reply.header("Cache-Control", "no-store");
    const { result } = await publicBoard(app.log);
    return reply.type("application/atom+xml").send(buildAtomXml(result, new Date()));
  });
}

function signed(n: number) {
  return (n > 0 ? "+" : "") + n.toFixed(1);
}

export function buildAtomXml(
  result: { data: BestBet[]; gameBets: BestGameBet[] }, now: Date,
): string {
  const open = (pick: BestBet | BestGameBet) => {
    if (typeof pick.gameLabel !== "string" || typeof pick.gameDate !== "string" ||
        typeof pick.generatedAt !== "string" || typeof pick.observedAt !== "string") return false;
    if ("market" in pick) {
      if (!Number.isFinite(pick.modelValue) ||
          (pick.market === "total" ? !["over", "under"].includes(pick.side) :
            !["spread", "moneyline"].includes(pick.market) || !["home", "away"].includes(pick.side))) return false;
    } else if (![pick.modelMid, pick.modelLow, pick.modelHigh].every(Number.isFinite) ||
        !["over", "under"].includes(pick.side) || !["strong", "moderate", "lean"].includes(pick.strengthTier) ||
        typeof pick.playerName !== "string" || typeof pick.stat !== "string" ||
        (pick.expertTopRationale != null && typeof pick.expertTopRationale !== "string")) return false;
    const generated = Date.parse(pick.generatedAt);
    const observed = Date.parse(pick.observedAt);
    return Date.parse(pick.gameDate) > +now && generated <= +now &&
      observed <= ("market" in pick ? generated : +now) &&
      (!("isPregame" in pick) || pick.isPregame !== false) &&
      identifiedBook(pick.bookSource) && Number.isFinite(pick.bookLine) && Number.isFinite(pick.edge);
  };
  function matches(edge: number, expected: number, positive: boolean) {
    return (positive ? edge > 0 : edge < 0) && Math.sign(edge) === Math.sign(expected) &&
      Math.abs(edge - expected) <= 0.05 + 1e-9;
  }
  const bets = result.data.filter(b => !("market" in b) && open(b) && b.bookLine > 0 &&
    matches(b.edge, b.modelMid - b.bookLine, b.side === "over"));
  const gameBets = result.gameBets.filter(g => {
    if (!("market" in g) || !open(g)) return false;
    if (g.market === "spread") return matches(g.edge, g.modelValue + g.bookLine, g.side === "home");
    if (g.market === "total") return g.bookLine > 0 && matches(g.edge, g.modelValue - g.bookLine, g.side === "over");
    return g.bookLine > 0 && g.bookLine < 1 && g.modelValue >= 0 && g.modelValue <= 1;
  });
  const updatedIso = now.toISOString();
  const entries: string[] = [];

  for (const b of bets.slice(0, 10)) {
    entries.push(buildEntry({
      id: `${b.gameId}-${b.playerId}-${b.stat}-${b.side}`,
      title: `${b.playerName} ${b.side.toUpperCase()} ${b.bookLine.toFixed(1)} ${b.stat}`,
      summary: `${b.gameLabel} · model ${b.modelLow.toFixed(1)}–${b.modelHigh.toFixed(1)} (mid ${b.modelMid.toFixed(1)}) · edge ${signed(b.side === "under" ? -b.edge : b.edge)} · ${b.strengthTier.toUpperCase()}${b.expertTopRationale ? ` · "${b.expertTopRationale.slice(0, 180)}"` : ""}`,
      url: `${FRONTEND_URL}/best-bets`,
      updatedIso,
      category: "Player props",
    }));
  }

  for (const g of gameBets.slice(0, 5)) {
    // Storage uses the home handicap and the home margin, or the
    // total's over edge. Readers need the selected side throughout.
    const sign = g.market === "spread" && g.side === "away" ? -1 : 1;
    const line = g.market === "spread" ? signed(sign * g.bookLine) :
      g.market === "moneyline" ? "" : g.bookLine.toFixed(1);
    const comparison = g.market === "spread" ? `${g.side} margin ${signed(sign * g.modelValue)}` :
      g.market === "moneyline" ? `win chance ${(100 * g.modelValue).toFixed(1)}%` :
      `total ${g.modelValue.toFixed(1)}`;
    const edge = g.market === "moneyline" ? signed(100 * (g.modelValue - g.bookLine)) + " pp" :
      signed(g.side === "under" ? -g.edge : sign * g.edge);
    entries.push(buildEntry({
      id: `${g.gameId}-${g.market}-${g.side}`,
      title: `${g.gameLabel} — ${g.market.toUpperCase()} ${g.side.toUpperCase()} ${line}`.trim(),
      summary: `Model ${comparison} · edge ${edge} · ${g.bookSource}`,
      url: `${FRONTEND_URL}/best-bets`,
      updatedIso,
      category: "Game lines",
    }));
  }

  if (entries.length === 0) {
    entries.push(buildEntry({
      id: `no-picks-${updatedIso.slice(0, 10)}`,
      title: "No open picks right now",
      summary:
        "There are no upcoming picks with verified pregame prices on the current board.",
      url: `${FRONTEND_URL}/best-bets`,
      updatedIso,
      category: "Status",
    }));
  }

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<feed xmlns="http://www.w3.org/2005/Atom">`,
    `  <title>${escapeXml(FEED_TITLE)}</title>`,
    `  <subtitle>${escapeXml(FEED_SUBTITLE)}</subtitle>`,
    `  <link href="${FRONTEND_URL}/feed.xml" rel="self"/>`,
    `  <link href="${FRONTEND_URL}/best-bets"/>`,
    `  <id>${FRONTEND_URL}/</id>`,
    `  <updated>${updatedIso}</updated>`,
    `  <author><name>Hoop Sniper</name></author>`,
    ...entries,
    `</feed>`,
  ].join("\n");
}

function buildEntry(opts: {
  id: string;
  title: string;
  summary: string;
  url: string;
  updatedIso: string;
  category: string;
}): string {
  // tag: URI for the entry id — Atom recommends stable, opaque
  // identifiers. We use a tag URI scheme bound to hoopsniper.app so
  // feed readers dedupe correctly across re-fetches.
  const tagId = `tag:hoopsniper.app,2026:${opts.id}`;
  return [
    `  <entry>`,
    `    <id>${escapeXml(tagId)}</id>`,
    `    <title>${escapeXml(opts.title)}</title>`,
    `    <link href="${escapeXml(opts.url)}"/>`,
    `    <category term="${escapeXml(opts.category)}"/>`,
    `    <updated>${opts.updatedIso}</updated>`,
    `    <summary type="text">${escapeXml(opts.summary)}</summary>`,
    `  </entry>`,
  ].join("\n");
}

function escapeXml(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
