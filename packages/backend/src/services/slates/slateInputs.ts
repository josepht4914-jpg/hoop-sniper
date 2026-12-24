import type { PrismaClient } from "@prisma/client";
import { z } from "zod";
import { PLAYER_PROJECTION_VERSION } from "../analytics/matchupAnalyzer";

const code = z.string().regex(/^[A-Z]{2,4}$/);
const id = z.string().regex(/^[1-9]\d{0,11}$/);
const stat = z.number().finite().nonnegative();
export const player = z.object({
  name: z.string().trim().min(1).max(100), team: code,
  pts: stat, reb: stat, ast: stat, status: z.string().max(100).optional(),
});
export type Player = z.infer<typeof player>;
export const snapshot = z.object({
  id, home: code, away: code, tip: z.string().datetime(), generatedAt: z.string().datetime(),
  phase: z.enum(["preview", "pregame", "lineup", "locked"]),
  source: z.enum(["model", "public"]), players: z.array(player).min(1).max(60),
}).refine(g => g.home !== g.away && Date.parse(g.generatedAt) < Date.parse(g.tip) &&
  [g.home, g.away].every(team => g.players.some(p => p.team === team)) &&
  g.players.every(p => p.team === g.home || p.team === g.away));
export type Snapshot = z.infer<typeof snapshot>;
export type Fixture = {
  id: string; home: string; away: string; homeId: string; awayId: string; tip: string;
  state: "scheduled" | "started" | "removed";
};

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
export async function schedule(day: string, fetchImpl = fetch): Promise<Fixture[]> {
  const res = await fetchImpl("https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard?dates=" + day,
    { signal: AbortSignal.timeout(8000), redirect: "error" });
  if (!res.ok) throw new Error("Schedule request failed");
  const { events } = z.object({ events: z.array(z.unknown()).max(40) }).parse(await res.json());
  const result: Fixture[] = [];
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

// Only called after a scheduled write. Extract the six fields we display in
// Postgres, avoiding the full projections, factors, play history and prose.
export async function readModelBatch(db: PrismaClient, now: Date): Promise<ModelGame[]> {
  // Prisma DateTime columns store UTC without a timezone. Cast ISO text
  // explicitly to avoid applying the Postgres session timezone to the cutoff.
  const rows = await db.$queryRaw<Array<{
    gameId: string; tip: Date; generatedAt: Date; home: string; away: string; name: string; side: string;
    pts: unknown; reb: unknown; ast: unknown;
  }>>`
    SELECT g.id AS "gameId", g.date AS tip, ma.generated_at AS "generatedAt",
           h.abbreviation AS home, a.abbreviation AS away,
           p->>'name' AS name, p->>'team' AS side,
           m.mids->'points' AS pts, m.mids->'rebounds' AS reb, m.mids->'assists' AS ast
    FROM games g
    JOIN teams h ON g.home_team_id = h.id
    JOIN teams a ON g.away_team_id = a.id
    JOIN matchup_analyses ma ON ma.game_id = g.id
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(ma.player_projections) = 'array'
      THEN ma.player_projections ELSE '[]'::jsonb END) p
    CROSS JOIN LATERAL (
      SELECT jsonb_object_agg(v->>'stat', v->'mid') FILTER (WHERE v->>'stat' IS NOT NULL) AS mids
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p->'projections') = 'array'
        THEN p->'projections' ELSE '[]'::jsonb END) v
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
    const info = { home: r.home, away: r.away, tip: r.tip.toISOString(), generatedAt: r.generatedAt.toISOString() };
    const team = r.side === "home" ? r.home : r.away;
    const parsed = player.safeParse({ ...r, team: aliases[team] ?? team });
    if (!parsed.success) continue;
    const key = r.gameId;
    const game = games.get(key) ?? { ...info, players: [] as Player[] };
    game.players.push(parsed.data);
    games.set(key, game);
  }
  return Array.from(games.values());
}
