import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { PLAYER_PROJECTION_VERSION } from "../analytics/projectionVersion";
import { forecastMatchesTip } from "../analytics/marketPair";

export function checkpoint(remaining: number) {
  const minute = 60_000, hour = 60 * minute;
  if (remaining <= 0) return "locked";
  if (remaining <= 30 * minute) return "lineup";
  if (remaining <= 3 * hour) return "pregame";
  return remaining <= 24 * hour ? "preview" : "early";
}
const code = z.string().regex(/^[A-Z]{2,4}$/);
const id = z.string().regex(/^[1-9]\d{0,11}$/);
const stat = z.number().finite().nonnegative();
const line = z.object({ pts: stat, reb: stat, ast: stat });
const averages = line.extend({ min: stat });
const names = z.array(z.string().trim().min(1).max(100)).max(60);
const basis = z.object({
  games: stat.int().positive(), season: averages, recent: averages.extend({ games: stat.int().min(1).max(3) }).optional(),
  priorPct: stat.max(100), prior: z.enum(["G", "F", "C", "NBA"]),
  venue: z.enum(["home", "away", "neutral"]).optional(), court: z.number().min(-1).max(1),
  backToBackPct: stat.max(10), base: line, min: stat.max(48),
  out: names.optional(),
  shots: z.object({ fga: stat, fgm: stat, fta: stat, tpa: stat, tpm: stat }).optional(),
  rotation: z.object({ minutes: stat.max(42), games: stat.int().min(2).max(3), absences: names.min(1) }).optional(),
  matchup: z.object({ pace: stat, defense: line, games: stat.int().positive() }).optional(),
});
export type Basis = z.infer<typeof basis>;
const modelBasis = z.object({
  base: line, seasonPts: stat.optional(),
  factors: z.array(z.object({ label: z.string().min(1).max(100), delta: z.number().finite() })).max(3),
});
export const player = z.object({
  name: z.string().trim().min(1).max(100), team: code,
  id: id.optional(), basis: basis.optional(), model: modelBasis.optional(),
  pts: stat, reb: stat, ast: stat, status: z.string().max(100).optional(),
});
export type Player = z.infer<typeof player>;
export const snapshot = z.object({
  id, home: code, away: code, tip: z.string().datetime(), generatedAt: z.string().datetime(),
  phase: z.enum(["preview", "pregame", "lineup", "locked"]),
  projectionVersion: z.string().regex(/^v[0-9]+$/).optional(),
  source: z.enum(["model", "public"]), players: z.array(player).min(1).max(60),
}).refine(g => g.home !== g.away && Date.parse(g.generatedAt) < Date.parse(g.tip) &&
  [g.home, g.away].every(team => g.players.some(p => p.team === team)) &&
  g.players.every(p => p.team === g.home || p.team === g.away));
// The slate reader also supplies the last successful availability check.
export type Snapshot = z.infer<typeof snapshot> & { checkedAt?: string };
export type Fixture = {
  id: string; home: string; away: string; homeId: string; awayId: string; tip: string;
  state: "scheduled" | "started" | "removed";
};
// Preserve the array API for callers that only need the valid fixtures.
// A partial list can confirm an event, but cannot establish its absence.
export type DaySchedule = Fixture[] & { partial?: true };

const et = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});
export function dayKey(ms: number, offset = 0): string {
  const parts = et.formatToParts(ms);
  const [y, m, d] = ["year", "month", "day"].map(k => Number(parts.find(p => p.type === k)?.value));
  return new Date(Date.UTC(y, m - 1, d + offset)).toISOString().slice(0, 10).replace(/-/g, "");
}

const team = z.object({ homeAway: z.enum(["home", "away"]), team: z.object({ id, abbreviation: code }) });
const event = z.object({
  id, date: z.string(), status: z.object({ type: z.object({ name: z.string(), state: z.string() }) }),
  competitions: z.array(z.object({ competitors: z.array(team).length(2) })).min(1),
});
export async function schedule(day: string, fetchImpl = fetch): Promise<DaySchedule> {
  const res = await fetchImpl("https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=" + day,
    { signal: AbortSignal.timeout(8000), redirect: "error" });
  if (!res.ok) throw new Error("Schedule request failed");
  const { events } = z.object({ events: z.array(z.unknown()).max(40) }).parse(await res.json());
  const result: DaySchedule = [];
  for (const raw of events) {
    const parsed = event.safeParse(raw);
    if (!parsed.success) continue;
    const { id, date, status, competitions } = parsed.data;
    const time = Date.parse(date);
    if (!Number.isFinite(time) || dayKey(time) !== day) continue;
    const side = (s: string) => competitions[0].competitors.find(c => c.homeAway === s)?.team;
    const home = side("home"), away = side("away");
    if (!home || !away || home.id === away.id || home.abbreviation === away.abbreviation) continue;
    const state = status.type.state === "pre" && status.type.name === "STATUS_SCHEDULED"
      ? "scheduled" : /CANCEL|POSTPONE|SUSPEND/.test(status.type.name) || status.type.state === "pre"
        ? "removed" : "started";
    result.push({ id, home: home.abbreviation, away: away.abbreviation, homeId: home.id, awayId: away.id,
      tip: new Date(time).toISOString(), state });
  }
  if (events.length && !result.length) throw new Error("Invalid schedule");
  if (result.length !== events.length) result.partial = true;
  return result;
}

export type ModelGame = {
  home: string; away: string; tip: string; generatedAt: string; players: Player[];
};
const aliases: Record<string, string> = {
  NOP: "NO", UTA: "UTAH", GSW: "GS", WAS: "WSH", SAS: "SA", NYK: "NY", BRK: "BKN", PHO: "PHX",
};
export function modelKey(g: Pick<ModelGame, "tip" | "home" | "away">): string {
  return [dayKey(Date.parse(g.tip)), aliases[g.home] ?? g.home, aliases[g.away] ?? g.away].join("/");
}

// Only called after a scheduled write. Limit the transfer to the values,
// baselines and three largest scoring factors. Never send the full model
// JSON, market histories or narrative text to the public board.
export async function readModelBatch(db: PrismaClient, now: Date): Promise<ModelGame[]> {
  // Prisma DateTime columns store UTC without a timezone. Cast ISO text
  // explicitly to avoid applying the Postgres session timezone to the cutoff.
  const rows = await db.$queryRaw<Array<{
    gameId: string; tip: Date; generatedAt: Date; home: string; away: string; name: string; side: string;
    updatedAt: Date; modelProjection: unknown;
    pts: unknown; reb: unknown; ast: unknown; base: unknown; seasonPts: unknown; factors: unknown;
  }>>`
    SELECT g.id AS "gameId", g.date AS tip, ma.generated_at AS "generatedAt",
           g.updated_at AS "updatedAt",
           CASE WHEN ma.model_projection ? 'issuedTip' THEN
             jsonb_build_object('issuedTip', ma.model_projection->'issuedTip') END AS "modelProjection",
           h.abbreviation AS home, a.abbreviation AS away,
           p->>'name' AS name, p->>'team' AS side,
           m.mids->'points' AS pts, m.mids->'rebounds' AS reb, m.mids->'assists' AS ast,
           jsonb_build_object('pts',m.baselines->'points','reb',m.baselines->'rebounds',
                              'ast',m.baselines->'assists') AS base, p->'ppgSeason' AS "seasonPts",
           (SELECT jsonb_agg(jsonb_build_object('label', label, 'delta', delta))
            FROM (SELECT left(f->>'label', 100) AS label, f->'delta' AS delta
                  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p->'factors') = 'array'
                    THEN p->'factors' ELSE '[]'::jsonb END) f
                  WHERE jsonb_typeof(f->'delta') = 'number' AND jsonb_typeof(f->'label') = 'string'
                  ORDER BY abs(CASE WHEN jsonb_typeof(f->'delta') = 'number' THEN (f->>'delta')::numeric END) DESC
                  LIMIT 3) selected) AS factors
    FROM games g
    JOIN teams h ON g.home_team_id = h.id
    JOIN teams a ON g.away_team_id = a.id
    JOIN matchup_analyses ma ON ma.game_id = g.id
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(ma.player_projections) = 'array'
      THEN ma.player_projections ELSE '[]'::jsonb END) p
    CROSS JOIN LATERAL (
      SELECT jsonb_object_agg(v->>'stat', v->'mid') AS mids,
             jsonb_object_agg(v->>'stat', v->'baseline') AS baselines
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p->'projections') = 'array'
        THEN p->'projections' ELSE '[]'::jsonb END) v
      WHERE v->>'stat' IN ('points','rebounds','assists')
    ) m
    WHERE g.date > ${now.toISOString()}::timestamp
      AND g.date <= ${new Date(+now + 48 * 3600000).toISOString()}::timestamp
      AND g.home_score IS NULL AND g.away_score IS NULL
      AND ma.generated_at <= ${now.toISOString()}::timestamp AND ma.generated_at < g.date
      AND p->>'projectionVersion' = ${PLAYER_PROJECTION_VERSION}
    ORDER BY g.date, name LIMIT 1200
  `;
  const games = new Map<string, ModelGame>();
  for (const r of rows) {
    if (r.side !== "home" && r.side !== "away") continue;
    if (!forecastMatchesTip(r, { date: r.tip, updatedAt: r.updatedAt }, +now)) continue;
    const info = { home: r.home, away: r.away, tip: r.tip.toISOString(), generatedAt: r.generatedAt.toISOString() };
    const team = r.side === "home" ? r.home : r.away;
    const model = modelBasis.safeParse({ base: r.base, seasonPts: r.seasonPts ?? undefined, factors: r.factors ?? [] });
    const parsed = player.safeParse({ ...r, model: model.success ? model.data : undefined, team: aliases[team] ?? team });
    if (!parsed.success) continue;
    const key = r.gameId;
    const game = games.get(key) ?? { ...info, players: [] as Player[] };
    game.players.push(parsed.data);
    games.set(key, game);
  }
  return Array.from(games.values());
}
