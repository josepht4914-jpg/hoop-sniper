// Tweet/Bluesky copy variants for A/B testing. Three hooks — each
// optimized for a different reader psychology:
//
//   v-a "MODEL CALL"        — data-forward. Leads with the pick + the
//                              number. Best for analytics-minded
//                              followers who care about the math.
//   v-b "EDGE STORY"        — narrative hook. Leads with the surprise:
//                              "the biggest gap is X". Better for
//                              casual readers + retweets.
//   v-c "CONFIDENCE TIER"   — strength-led. Opens with STRONG/MODERATE
//                              tier word. Bettor psychology — readers
//                              filter by tier first.
//
// Selection is round-robin keyed by date so the same variant doesn't
// fire two days in a row, and we get even distribution over time. A
// pure random would cluster sometimes (3 v-a in a row by chance).
//
// Each variant returns the FULL post body including hashtags. The
// caller appends nothing — that keeps the per-variant character
// budget under each variant's control.

import type { BestBet, BestGameBet } from "../bestBets/computeBestBets";
import { SITE_BEST_BETS_HOST_PATH } from "./brand";

const STAT_UNIT: Record<string, string> = {
  points: "PTS",
  rebounds: "REB",
  assists: "AST",
  threes: "3PM",
  pra: "PRA",
};

export type VariantId = "v-a" | "v-b" | "v-c";

const VARIANT_ORDER: VariantId[] = ["v-a", "v-b", "v-c"];

export interface RenderVariantInput {
  top: BestBet[];
  supplement: BestGameBet[];
  now: Date;
  // Optional override. When unset we pick by date rotation.
  variant?: VariantId;
}

export interface RenderedVariant {
  variant: VariantId;
  utmCampaign: string; // e.g. "2026-05-10-v-a"
  text: string;
}

// Date-keyed rotation: hash YYYY-MM-DD → index in VARIANT_ORDER.
// Pure function — same date → same variant — so a re-run of the
// cron doesn't double-post a different variant.
export function pickVariantForDate(date: Date): VariantId {
  const ymd = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
  // Days-since-epoch mod 3 → 0/1/2. Wraps every 3 days, hits all
  // three variants in each 3-day window.
  const dayNum = Math.floor(date.getTime() / (24 * 60 * 60 * 1000));
  return VARIANT_ORDER[((dayNum % VARIANT_ORDER.length) + VARIANT_ORDER.length) % VARIANT_ORDER.length];
}

export function utmCampaignFor(date: Date, variant: VariantId): string {
  const ymd = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
  return `${ymd}-${variant}`;
}

export function renderVariant(input: RenderVariantInput): RenderedVariant {
  const variant = input.variant ?? pickVariantForDate(input.now);
  const utmCampaign = utmCampaignFor(input.now, variant);
  const url = `${SITE_BEST_BETS_HOST_PATH}?utm_source=twitter&utm_campaign=${utmCampaign}`;
  const dateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    month: "short",
    day: "numeric",
  }).format(input.now);

  let text: string;
  if (variant === "v-a") {
    text = renderModelCall(input.top, input.supplement, dateLabel, url);
  } else if (variant === "v-b") {
    text = renderEdgeStory(input.top, input.supplement, url);
  } else {
    text = renderConfidenceTier(input.top, input.supplement, url);
  }

  // Belt-and-suspenders 278-char clamp (Twitter is 280, leaving 2
  // for safety on link-shortening rounding).
  if (text.length > 278) text = text.slice(0, 277) + "…";
  return { variant, utmCampaign, text };
}

// --- Variant A: "MODEL CALL" — list 3 picks with the model number ----

function renderModelCall(
  top: BestBet[],
  supplement: BestGameBet[],
  dateLabel: string,
  url: string,
): string {
  const lines: string[] = [`Hoop Sniper model picks · ${dateLabel}`, ""];
  const slots = pickSlots(top, supplement, 3);
  for (const s of slots) lines.push(s);
  lines.push("");
  lines.push(url);
  lines.push("#NBAPicks #NBAProps");
  return lines.join("\n");
}

// --- Variant B: "EDGE STORY" — narrative lead with the biggest gap ---

function renderEdgeStory(top: BestBet[], supplement: BestGameBet[], url: string): string {
  // Sort by absolute edge to surface the headline. Falls back to
  // game-bet hook if no player picks crossed.
  if (top.length > 0) {
    const hero = top[0];
    const unit = STAT_UNIT[hero.stat] ?? hero.stat;
    const lines: string[] = [
      `Biggest model-vs-market gap tonight:`,
      "",
      `${hero.playerName} — line ${hero.bookLine.toFixed(1)}, model ${hero.modelMid.toFixed(1)} (${hero.edge >= 0 ? "+" : ""}${hero.edge.toFixed(1)} ${unit} edge).`,
    ];
    // One supporting line if there's room.
    if (top.length > 1) {
      const second = top[1];
      lines.push("");
      lines.push(`Also: ${second.playerName} ${second.side.toUpperCase()} ${second.bookLine.toFixed(1)} ${STAT_UNIT[second.stat] ?? second.stat}.`);
    }
    lines.push("");
    lines.push(url);
    lines.push("#NBAPicks #NBAProps");
    return lines.join("\n");
  }
  const g = supplement[0];
  return [
    `Biggest model-vs-market gap tonight:`,
    "",
    `${g.gameLabel} ${g.market.toUpperCase()} ${g.side.toUpperCase()} ${g.bookLine.toFixed(1)} — model ${g.modelValue.toFixed(1)}, edge ${g.edge >= 0 ? "+" : ""}${g.edge.toFixed(1)}.`,
    "",
    url,
    "#NBAPicks #NBAProps",
  ].join("\n");
}

// --- Variant C: "CONFIDENCE TIER" — lead with STRONG / MODERATE ------

function renderConfidenceTier(
  top: BestBet[],
  supplement: BestGameBet[],
  url: string,
): string {
  const strongs = top.filter((b) => b.strengthTier === "strong").slice(0, 2);
  const tier = strongs.length > 0 ? "STRONG" : "MODERATE";
  const picks = (strongs.length > 0 ? strongs : top.slice(0, 2));

  const lines: string[] = [`${tier} tier picks tonight:`, ""];
  for (const b of picks) {
    const unit = STAT_UNIT[b.stat] ?? b.stat;
    lines.push(
      `→ ${b.playerName} ${b.side.toUpperCase()} ${b.bookLine.toFixed(1)} ${unit} (edge ${b.edge >= 0 ? "+" : ""}${b.edge.toFixed(1)})`,
    );
  }
  if (picks.length === 0 && supplement.length > 0) {
    const g = supplement[0];
    lines.push(`→ ${g.gameLabel} ${g.side.toUpperCase()} ${g.bookLine.toFixed(1)} ${g.market.toUpperCase()}`);
  }
  lines.push("");
  lines.push(`Model + sharp money + expert consensus all agree.`);
  lines.push("");
  lines.push(url);
  lines.push("#NBAPicks #NBAProps");
  return lines.join("\n");
}

// Thread renderer — turns picks into a sequence of tweets for posting
// as a chained Twitter thread. Each pick gets its own tweet with its
// own slide image attached. Structure:
//   tweet 1 (lead): date label + #1 pick (the strongest one)
//   tweet 2..N    : each remaining pick with brief detail
//   tweet last    : closer with link to the best-bets page
//
// Returns {variant, utmCampaign, tweets[]} where tweets[i].text is
// the pre-clamped body and tweets[i].imageIndex points to which of
// the rendered slide PNGs should attach to it (so the caller can
// pull the right Buffer from the dailyReel pipeline's output).
export interface RenderedThread {
  variant: VariantId;
  utmCampaign: string;
  tweets: Array<{
    text: string;
    imageIndex: number; // which slide PNG to attach (0-indexed)
  }>;
}

export function renderTweetThread(input: RenderVariantInput): RenderedThread {
  const variant = input.variant ?? pickVariantForDate(input.now);
  const utmCampaign = utmCampaignFor(input.now, variant);
  const url = `${SITE_BEST_BETS_HOST_PATH}?utm_source=twitter&utm_campaign=${utmCampaign}`;
  const dateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(input.now);

  const tweets: Array<{ text: string; imageIndex: number }> = [];

  // Lead tweet — date + #1 pick + open the thread
  if (input.top.length > 0) {
    const lead = input.top[0];
    const unit = STAT_UNIT[lead.stat] ?? lead.stat;
    const leadText = [
      `Hoop Sniper model picks · ${dateLabel}`,
      ``,
      `#1: ${lead.playerName} ${lead.side.toUpperCase()} ${lead.bookLine.toFixed(1)} ${unit}`,
      `Model: ${lead.modelMid.toFixed(1)} · Edge: ${lead.edge >= 0 ? "+" : ""}${lead.edge.toFixed(1)} · ${lead.strengthTier.toUpperCase()}`,
      ``,
      `🧵 more picks below`,
    ].join("\n");
    tweets.push({ text: clamp280(leadText), imageIndex: 1 }); // slide 1 = hero player
  } else if (input.supplement.length > 0) {
    const g = input.supplement[0];
    const leadText = [
      `Hoop Sniper model picks · ${dateLabel}`,
      ``,
      `#1: ${g.gameLabel} ${g.market.toUpperCase()} ${g.side.toUpperCase()} ${g.bookLine.toFixed(1)}`,
      `Model: ${g.modelValue.toFixed(1)} · Edge: ${g.edge >= 0 ? "+" : ""}${g.edge.toFixed(1)}`,
      ``,
      `🧵 more picks below`,
    ].join("\n");
    tweets.push({ text: clamp280(leadText), imageIndex: 1 });
  } else {
    // No picks today — return a single status tweet, no thread.
    return {
      variant,
      utmCampaign,
      tweets: [
        {
          text: `No qualifying picks tonight from the Hoop Sniper model. By design — picks only ship with strong edge + independent confirmation.\n\n${url}`,
          imageIndex: 0,
        },
      ],
    };
  }

  // Picks 2 and 3 — each with brief detail + image
  for (let i = 1; i < Math.min(input.top.length, 3); i++) {
    const p = input.top[i];
    const unit = STAT_UNIT[p.stat] ?? p.stat;
    const text = [
      `#${i + 1}: ${p.playerName} (${p.teamAbbr})`,
      `${p.side.toUpperCase()} ${p.bookLine.toFixed(1)} ${unit}`,
      ``,
      `Model: ${p.modelMid.toFixed(1)} (range ${p.modelLow.toFixed(1)}-${p.modelHigh.toFixed(1)})`,
      `Edge: ${p.edge >= 0 ? "+" : ""}${p.edge.toFixed(1)} · ${p.strengthTier.toUpperCase()}`,
      p.expertTopRationale
        ? ``
        : ``,
      p.expertTopRationale
        ? `"${p.expertTopRationale.slice(0, 130)}"`
        : ``,
    ]
      .filter((line) => line !== ``)
      .join("\n");
    // imageIndex i + 1 (slide 2 for pick 2, slide 3 for pick 3) — these
    // are the support-pick scenes in the carousel
    tweets.push({ text: clamp280(text), imageIndex: i + 1 });
  }

  // Closer — link to full breakdown
  const closer = [
    `Full breakdown + model reasoning:`,
    url,
    ``,
    `#NBA #NBAPicks #NBAProps`,
  ].join("\n");
  tweets.push({ text: clamp280(closer), imageIndex: 4 }); // slide 4 = outro/CTA

  return { variant, utmCampaign, tweets };
}

function clamp280(text: string): string {
  return text.length > 278 ? text.slice(0, 277) + "…" : text;
}

// Shared "slot builder" used by Variant A — turns picks into the
// compact one-liner format. Stops at N slots, mixes player + game
// bets if needed.
function pickSlots(
  top: BestBet[],
  supplement: BestGameBet[],
  max: number,
): string[] {
  const out: string[] = [];
  for (const b of top) {
    if (out.length >= max) break;
    const unit = STAT_UNIT[b.stat] ?? b.stat;
    out.push(
      `${b.playerName} ${b.side.toUpperCase()} ${b.bookLine.toFixed(1)} ${unit} (model ${b.modelMid.toFixed(1)})`,
    );
  }
  for (const g of supplement) {
    if (out.length >= max) break;
    if (g.market === "total") {
      out.push(`${g.gameLabel} ${g.side.toUpperCase()} ${g.bookLine.toFixed(1)}`);
    } else if (g.market === "spread") {
      const sign = g.bookLine >= 0 ? "+" : "";
      out.push(`${g.gameLabel} ${g.side.toUpperCase()} ${sign}${g.bookLine.toFixed(1)}`);
    } else {
      out.push(`${g.gameLabel} ${g.side.toUpperCase()} ML`);
    }
  }
  return out;
}
