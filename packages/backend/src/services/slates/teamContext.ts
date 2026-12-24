// A single ESPN season response has separate own and opponent totals. Match
// the split IDs, not their display order (both use the same category names).
import { z } from "zod";

const feed = z.object({
  requestedSeason: z.object({ year: z.number(), type: z.object({ type: z.number() }) }),
  pagination: z.object({ pages: z.literal(1), count: z.number().int() }),
  categories: z.array(z.object({ name: z.string(), names: z.array(z.string()).optional() })),
  teams: z.array(z.object({
    team: z.object({ id: z.string().regex(/^[1-9]\d{0,11}$/) }),
    categories: z.array(z.object({
      name: z.string(), splitId: z.string().optional(), values: z.array(z.unknown()),
    })),
  })),
});

export function parseTeamTotals(body: unknown) {
  const { requestedSeason, pagination, categories, teams } = feed.parse(body);
  if (teams.length < 3 || teams.length !== pagination.count ||
      new Set(teams.map(t => t.team.id)).size !== teams.length) throw new Error("Incomplete NBA team stats");
  const fields = new Map(categories.filter(c => c.names).map(c => [c.name, c.names!]));
  const lines = teams.map(team => {
    function split(id: string) {
      const get = (group: string, name: string) => {
        const index = fields.get(group)?.indexOf(name) ?? -1;
        const n = team.categories.find(c => c.name === group && c.splitId === id)?.values[index];
        if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw new Error("Invalid team totals");
        return n;
      };
      const off = (name: string) => get("offensive", name);
      return {
        games: get("general", "gamesPlayed"),
        poss: off("fieldGoalsAttempted") + .44 * off("freeThrowsAttempted") -
          off("offensiveRebounds") + off("turnovers"),
        pts: off("points"), reb: get("general", "rebounds"), ast: off("assists"),
      };
    }
    const own = split("0"), allowed = split("900");
    const games = own.games;
    const poss = (own.poss + allowed.poss) / 2;
    if (!Number.isInteger(games) || games <= 0 || games !== allowed.games ||
        poss / games < 65 || poss / games > 155 ||
        [allowed.pts, allowed.reb, allowed.ast].some(n => n <= 0)) throw new Error("Invalid possession data");
    return { id: team.team.id, games, poss, own, pts: allowed.pts, reb: allowed.reb, ast: allowed.ast };
  });
  return { year: requestedSeason.year, type: requestedSeason.type.type, lines };
}

const ratio = (n: number, cap: number) => Math.max(1 - cap, Math.min(1 + cap, n));

export function teamContext(data: ReturnType<typeof parseTeamTotals>, teamId: string, opponentId: string) {
  const team = data.lines.find(t => t.id === teamId);
  const opponent = data.lines.find(t => t.id === opponentId);
  if (!team || !opponent || team === opponent) return;
  // Exclude the opponent from its own empirical prior. Normalize allowed
  // PTS/REB/AST per estimated possession before applying a separate pace
  // multiplier. The player's own tempo already appears in the baseline.
  const rest = data.lines.filter(t => t !== opponent);
  const sum = (key: "games" | "poss" | "pts" | "reb" | "ast") =>
    rest.reduce((n, line) => n + line[key], 0);
  const possessions = sum("poss");
  const league = possessions / sum("games");
  // Use the same neutral tempo for both sides of a fixture. Otherwise
  // swapping team and opponent would change the expected pace itself.
  const neutral = (possessions - team.poss) / (sum("games") - team.games);
  const pace = (line: typeof team) => (line.poss + 12 * neutral) / (line.games + 12);
  const ownPace = pace(team);
  const expected = (ownPace + pace(opponent)) / 2;
  const allowed = (stat: "pts" | "reb" | "ast") => {
    const leagueRate = sum(stat) / possessions;
    const prior = 20 * league;
    const posterior = (opponent[stat] + prior * leagueRate) / (opponent.poss + prior);
    return ratio(posterior / leagueRate, .10);
  };
  return {
    pace: ratio(expected / ownPace, .06),
    defense: { pts: allowed("pts"), reb: allowed("reb"), ast: allowed("ast") },
    games: opponent.games,
  };
}
