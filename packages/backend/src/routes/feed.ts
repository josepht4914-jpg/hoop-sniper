// Atom 1.0 syndication feed at /feed.xml. Public, served at root so
// RSS readers (Feedly, Inoreader, NetNewsWire, etc.) and aggregator
// platforms (IFTTT, Zapier, news bots) can subscribe.
//
// Why Atom not RSS 2.0? Atom is the modern standard — every reader
// supports it, the spec is unambiguous, and it handles HTML content
// in <content type="html">…</content> without the RSS 2.0 escaping
// hell. Same syndication payoff.
//
// What gets feed'd: tonight's curated best bets (player props +
// game lines). One entry per pick. Each entry deep-links back to
// /best-bets so click-throughs land on the live page. Updated
// daily — the existing 6-hour cache covers Googlebot + reader
// polling without hammering the DB.

import { FastifyInstance } from "fastify";
import prisma from "../db";
import { getOrComputeSnapshot } from "../services/bestBets/bestBetsSnapshot";

const FRONTEND_URL = (process.env.FRONTEND_URL ?? "https://hoopsniper.vercel.app").replace(/\/$/, "");
const FEED_TITLE = "Hoop Sniper — Tonight's NBA Best Bets";
const FEED_SUBTITLE = "Model-vetted NBA prop picks and game lines, refreshed daily.";
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

let cached: { xml: string; at: number } | null = null;

export async function feedRoutes(app: FastifyInstance): Promise<void> {
  app.get("/feed.xml", async (_req, reply) => {
    const now = Date.now();
    if (cached && now - cached.at < CACHE_TTL_MS) {
      reply.type("application/atom+xml").header(
        "Cache-Control",
        "public, max-age=21600, s-maxage=21600",
      );
      return cached.xml;
    }

    const xml = await buildAtomXml(prisma);
    cached = { xml, at: now };
    reply.type("application/atom+xml").header(
      "Cache-Control",
      "public, max-age=21600, s-maxage=21600",
    );
    return xml;
  });
}

async function buildAtomXml(
  prismaClient: import("@prisma/client").PrismaClient,
): Promise<string> {
  // Read today's picks from the daily snapshot (July 2026 perf audit)
  // — the same row /api/games/best-bets serves — instead of re-running
  // the full computeBestBets pipeline per feed rebuild. Feed readers
  // poll on schedules we don't control; each cache-miss rebuild was
  // paying the whole multi-query compute AND could surface different
  // picks than the page the entries deep-link to whenever upstream
  // inputs shifted intra-day. The snapshot pins both: cheap read,
  // byte-identical picks to /best-bets. getOrComputeSnapshot falls
  // back to a live compute (and writes the row) only when no snapshot
  // exists for today yet. Falls back gracefully when there's nothing
  // today (no picks → empty feed with a single "no picks today" entry
  // so subscribers know the source is alive).
  const { result } = await getOrComputeSnapshot(prismaClient);
  const { data: bets, gameBets } = result;

  const updatedIso = new Date().toISOString();
  const entries: string[] = [];

  for (const b of bets.slice(0, 10)) {
    entries.push(buildEntry({
      id: `${b.gameId}-${b.playerId}-${b.stat}-${b.side}`,
      title: `${b.playerName} ${b.side.toUpperCase()} ${b.bookLine.toFixed(1)} ${b.stat}`,
      summary: `${b.gameLabel} · model ${b.modelLow.toFixed(1)}–${b.modelHigh.toFixed(1)} (mid ${b.modelMid.toFixed(1)}) · edge ${b.edge >= 0 ? "+" : ""}${b.edge.toFixed(1)} · ${b.strengthTier.toUpperCase()}${b.expertTopRationale ? ` · "${b.expertTopRationale.slice(0, 180)}"` : ""}`,
      url: `${FRONTEND_URL}/best-bets`,
      updatedIso: b.gameDate || updatedIso,
      category: "Player props",
    }));
  }

  for (const g of gameBets.slice(0, 5)) {
    entries.push(buildEntry({
      id: `${g.gameId}-${g.market}-${g.side}`,
      title: `${g.gameLabel} — ${g.market.toUpperCase()} ${g.side.toUpperCase()} ${g.bookLine.toFixed(1)}`,
      summary: `Model ${g.modelValue.toFixed(1)} · edge ${g.edge >= 0 ? "+" : ""}${g.edge.toFixed(1)}. ${g.rationale}`,
      url: `${FRONTEND_URL}/best-bets`,
      updatedIso: g.gameDate || updatedIso,
      category: "Game lines",
    }));
  }

  if (entries.length === 0) {
    entries.push(buildEntry({
      id: `no-picks-${updatedIso.slice(0, 10)}`,
      title: "No qualifying picks today",
      summary:
        "The model didn't flag any picks today. By design — Hoop Sniper only surfaces bets with a strong edge AND independent confirmation.",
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
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
