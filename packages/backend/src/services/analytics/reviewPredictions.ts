import { z } from "zod";
import type { Snapshot } from "../slates/slateInputs";
import type { BestBetsResult } from "../bestBets/computeBestBets";
import type { PlayerBox, PostgameBox } from "./postgameBox";
import { identifiedBook, reportVersion, savedVersion, verifiedPropQuote } from "./marketPair";

const number = z.number().finite();
const name = z.string().trim().min(1).max(100);
const date = z.string().datetime();
const prop = z.enum(["points", "rebounds", "assists", "threes", "pra"]);
const market = z.union([prop, z.enum(["winner", "margin", "total"])]);
export const prediction = z
  .object({
    model: name,
    market,
    predicted: number,
    captured: date,
    generated: date.optional(),
    name: name.optional(),
    team: name.optional(),
    playerId: name.optional(),
    line: number.optional(),
    book: name.optional(),
    observed: date.optional(),
    odds: z.object({ home: number, away: number, observed: date }).optional(),
    baseline: number.optional(),
    min: number.positive().optional(),
    recentMin: number.optional(),
    seasonMin: number.optional(),
    status: name.optional(),
    out: z.array(name).optional(),
    rotation: z.object({ minutes: number, games: number, absences: z.array(name) }).optional(),
    shots: z.object({ fgm: number, fga: number, tpm: number, tpa: number, fta: number }).optional(),
    factors: z.array(z.object({ label: name, delta: number })).optional(),
    pace: number.optional(),
    defense: number.optional(),
    rest: number.optional(),
    adjusted: number.optional(),
    rule: name.optional(),
    previous: z.boolean().optional(),
    side: z.enum(["over", "under", "home", "away", "neutral"]).optional(),
  })
  .refine(
    (r) =>
      (r.market !== "winner" || (r.predicted >= 0 && r.predicted <= 1)) &&
      (r.market === "margin" || r.predicted >= 0) &&
      (!r.generated || Date.parse(r.generated) <= Date.parse(r.captured)) &&
      (!r.observed || r.model === "Season total v1" || Date.parse(r.observed) <= Date.parse(r.captured)) &&
      (!prop.safeParse(r.market).success || !!(r.name && r.team)),
  );
export type Forecast = z.infer<typeof prediction>;
export const alias = (s: string) =>
  new Map(
    Object.entries({
      NOP: "NO",
      UTA: "UTAH",
      GSW: "GS",
      WAS: "WSH",
      SAS: "SA",
      NYK: "NY",
      BRK: "BKN",
      PHO: "PHX",
    }),
  ).get(s) ?? s;
const clean = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
export function target(r: Forecast) {
  return [r.team, r.playerId || clean(r.name ?? "")].join("/");
}
export function slateModel(s: Snapshot) {
  // v34 was the last board writer before versioned snapshot metadata.
  return s.source === "public" ? "Public v2" : "Board " + (s.projectionVersion ?? "v34");
}
export function eligibleForecast(r: Forecast) {
  // Older archived Best Bets can lack a source or quote clock. Preserve
  // their results in detail, but never score them as verified picks.
  if (r.model.endsWith(" legacy")) return false;
  if (!r.model.startsWith("Best Bets ")) return true;
  return !!r.generated && !!r.observed && identifiedBook(r.book) && r.line != null &&
    (prop.safeParse(r.market).success || Date.parse(r.observed) <= Date.parse(r.generated)) &&
    (r.market === "margin" || r.line > 0);
}
export function publicRows(s: Snapshot, captured: string): Forecast[] {
  const results: Forecast[] = [];
  for (const p of s.players) {
    const b = p.basis;
    const info = {
      model: slateModel(s),
      captured,
      generated: s.generatedAt,
      name: p.name,
      team: p.team,
      playerId: p.id,
      status: p.status,
      min: b?.min || undefined,
      recentMin: b?.recent?.min,
      seasonMin: b?.season.min,
      out: b?.out,
      rotation: b?.rotation,
      shots: b?.shots,
      pace: b?.matchup?.pace,
      rest: b?.backToBackPct,
    };
    for (const [key, m] of [
      ["pts", "points"],
      ["reb", "rebounds"],
      ["ast", "assists"],
    ] as const) {
      results.push({
        ...info,
        market: m,
        predicted: p[key],
        baseline: (b ?? p.model)?.base[key],
        defense: b?.matchup?.defense[key],
        factors: key === "pts" ? p.model?.factors : undefined,
      });
    }
    if (b) {
      results.push({
        ...info,
        model: "Combined v1",
        market: "pra",
        predicted: +(p.pts + p.reb + p.ast).toFixed(1),
      });
      if (b.shots)
        results.push({ ...info, model: "Season rate v1", market: "threes", predicted: b.shots.tpm });
    }
  }
  return results;
}
const model = z.object({
  projectionVersion: z.unknown().optional(),
  homeWinProb: number,
  impliedMargin: number,
  impliedTotal: number,
  markets: z
    .object({
      observedAt: date,
      homeSpread: number.optional(),
      spreadBook: name.optional(),
      total: number.optional(),
      totalBook: name.optional(),
    })
    .nullish().catch(undefined),
});
const player = z.object({
  name,
  team: z.enum(["home", "away"]),
  projectionVersion: name,
  projections: z.array(z.unknown()),
});
const stat = z.object({
  stat: prop,
  mid: number,
  baseline: number.optional(),
  leaning: z.enum(["over", "under", "neutral"]).optional(),
  factors: z.array(z.object({ label: z.string(), delta: number })).optional(),
  // Keep the projection even when the saved quote cannot be verified.
  bookLine: z.unknown().optional(),
});
export function matchupRows(
  home: string,
  away: string,
  projection: unknown,
  players: unknown,
  generated: string,
  captured: string,
  tip: string,
) {
  const rows: Forecast[] = [];
  const m = model.safeParse(projection);
  if (m.success) {
    const v = m.data,
      q = v.markets;
    const version = reportVersion(v.projectionVersion, players);
    const common = { model: "Matchup " + (version ?? "legacy"), captured, generated };
    const valid = q && Date.parse(q.observedAt) <= Date.parse(generated) &&
      Date.parse(generated) <= Date.parse(captured) && Date.parse(captured) < Date.parse(tip);
    rows.push(
      { ...common, market: "winner", predicted: v.homeWinProb },
      {
        ...common,
        market: "margin",
        predicted: v.impliedMargin,
        ...(valid && identifiedBook(q.spreadBook) && q.homeSpread != null &&
          { book: q.spreadBook, line: q.homeSpread, observed: q.observedAt }),
      },
      {
        ...common,
        market: "total",
        predicted: v.impliedTotal,
        ...(valid && identifiedBook(q.totalBook) && q.total != null && q.total > 0 &&
          { book: q.totalBook, line: q.total, observed: q.observedAt }),
      },
    );
  }
  for (const raw of Array.isArray(players) ? players : []) {
    const p = player.safeParse(raw);
    if (!p.success) continue;
    for (const item of p.data.projections) {
      const s = stat.safeParse(item);
      if (!s.success) continue;
      const v = s.data,
        q = verifiedPropQuote(v.bookLine, Date.parse(captured), Date.parse(tip));
      rows.push({
        model: "Matchup " + (savedVersion(p.data.projectionVersion) ?? "legacy"),
        market: v.stat,
        captured,
        generated,
        name: p.data.name,
        team: p.data.team === "home" ? home : away,
        predicted: v.mid,
        baseline: v.baseline,
        factors: v.factors
          ?.filter((f) => f.delta !== 0)
          .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
          .slice(0, 6)
          .map((f) => ({ label: f.label.slice(0, 100), delta: f.delta })),
        ...(q && {
          book: q.book,
          line: q.value,
          observed: q.capturedAt,
          side: v.leaning,
        }),
      });
    }
  }
  return rows;
}
export function bestRows(
  b: BestBetsResult,
  captured: string,
  save: (label: string, tip: string, r: Forecast) => void,
) {
  // A cache read does not issue a forecast. Legacy snapshots without
  // a source clock remain visible on Best Bets but cannot be reissued.
  function source(p: BestBetsResult["data"][number] | BestBetsResult["gameBets"][number]) {
    if (typeof p.gameLabel !== "string" || !p.generatedAt || !p.observedAt ||
        !identifiedBook(p.bookSource) || !Number.isFinite(p.bookLine) ||
        (("stat" in p || p.market === "total") && p.bookLine <= 0) ||
        ("isPregame" in p && p.isPregame === false) ||
        !(Date.parse(p.generatedAt) <= Date.parse(captured) && Date.parse(captured) < Date.parse(p.gameDate)) ||
        !(Date.parse(p.observedAt) <= Date.parse("stat" in p ? captured : p.generatedAt))) return;
    return {
      model: "Best Bets " + (savedVersion(p.projectionVersion) ?? "legacy"),
      generated: p.generatedAt,
      observed: p.observedAt,
      captured,
    };
  }
  for (const p of b.data) {
    const m = prop.safeParse(p.stat);
    const origin = source(p);
    if (m.success && origin)
      save(p.gameLabel, p.gameDate, {
        ...origin,
        market: m.data,
        name: p.playerName,
        team: alias(p.teamAbbr),
        predicted: p.modelMid,
        book: p.bookSource,
        line: p.bookLine,
        side: p.side,
      });
  }
  for (const p of b.gameBets) {
    const origin = source(p);
    if (!origin || (p.market !== "spread" && p.market !== "total")) continue;
    save(p.gameLabel, p.gameDate, {
      ...origin,
      market: p.market === "spread" ? "margin" : "total",
      predicted: p.modelValue,
      book: p.bookSource,
      line: p.bookLine,
      side: p.side,
    });
  }
}
function findPlayer(r: Forecast, players: PlayerBox[]) {
  const choices = players.filter(
    (p) => p.team === r.team && (r.playerId ? p.id === r.playerId : clean(p.name) === clean(r.name!)),
  );
  return choices.length === 1 ? choices[0] : undefined;
}
export function gradeForecast(r: Forecast, final?: { home: number; away: number }, box?: PostgameBox) {
  const p = r.name && box ? findPlayer(r, box.players) : undefined;
  const a = !final
    ? undefined
    : r.market === "winner"
      ? Number(final.home > final.away)
      : r.market === "total"
        ? final.home + final.away
        : r.market === "margin"
          ? final.home - final.away
          : !p || p.dnp
            ? undefined
            : r.market === "points"
              ? p.pts
              : r.market === "rebounds"
                ? p.reb
                : r.market === "assists"
                  ? p.ast
                  : r.market === "threes"
                    ? p.threes
                    : p.pts != null && p.reb != null && p.ast != null
                      ? p.pts + p.reb + p.ast
                      : undefined;
  const winner = r.market === "winner",
    margin = r.market === "margin";
  const threshold = winner ? 0.5 : margin && r.line != null ? -r.line : r.line;
  const pick =
    threshold == null
      ? undefined
      : (r.side ??
        (r.predicted === threshold
          ? "neutral"
          : r.predicted > threshold
            ? winner || margin
              ? "home"
              : "over"
            : winner || margin
              ? "away"
              : "under"));
  const above = pick === "home" || pick === "over";
  const result = !final
    ? "Pending"
    : p?.dnp
      ? "Void"
      : a == null
        ? "No stats"
        : threshold == null
          ? "Projection"
          : pick === "neutral"
            ? "Pass"
            : a === threshold
              ? "Push"
              : a > threshold === above
                ? "Won"
                : "Lost";
  const error = a == null ? undefined : a - r.predicted;
  const minutesDelta =
    a != null && p?.min != null && r.min ? ((p.min - r.min) * r.predicted) / r.min : undefined;
  return {
    ...r,
    pick,
    result,
    actual: a,
    error,
    player: p,
    minutesDelta,
    rateDelta: minutesDelta != null ? error! - minutesDelta : undefined,
    cover:
      a != null && threshold != null && !winner && pick !== "neutral"
        ? (a - threshold) * (above ? 1 : -1)
        : undefined,
    loss: error == null ? undefined : winner ? error ** 2 : Math.abs(error),
  };
}
