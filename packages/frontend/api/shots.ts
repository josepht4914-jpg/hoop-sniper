// One compact public response per game, shared across player pages. The
// provider's full summary includes odds, editorial copy and unrelated feeds.
type RequestLike = { url?: string; method?: string };
type ResponseLike = {
  statusCode: number;
  setHeader(key: string, value: string): unknown;
  end(body: string): unknown;
};
export type FieldGoal = {
  id: string;
  period: number;
  clock: string;
  type: string;
  points: 2 | 3;
  made: boolean;
  feet: number | null;
  location: { x: number; y: number } | null;
};
export type ShotLog = { fg: string | null; three: string | null; attempts: FieldGoal[] };
export type ShotFeed = { game: string; players: Record<string, ShotLog> };

type Row = Record<string, unknown>;
const row = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const rows = (value: unknown) => Array.isArray(value) ? value.map(row) : [];
const validId = (value: unknown): value is string => typeof value === "string" && /^[1-9]\d{0,14}$/.test(value);
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const fraction = (value: unknown) => {
  const match = /^(\d{1,2})-(\d{1,2})$/.exec(text(value));
  return match && Number(match[1]) <= Number(match[2]) ? match[0] : null;
};

function extract(data: Row, game: string): ShotFeed {
  const header = row(data.header);
  const competition = rows(header.competitions)[0];
  if (header.id !== game || competition?.id !== game || row(row(competition.status).type).completed !== true ||
      !Array.isArray(data.plays) || !data.plays.length) throw new Error("Missing completed game");
  const players: Record<string, ShotLog> = {};
  for (const team of rows(row(data.boxscore).players)) {
    const sheet = rows(team.statistics)[0];
    if (!Array.isArray(sheet?.labels)) continue;
    const labels = sheet.labels;
    for (const item of rows(sheet.athletes)) {
      const id = row(item.athlete).id;
      if (item.didNotPlay || !validId(id) || !Array.isArray(item.stats)) continue;
      players[id] = { fg: fraction(item.stats[labels.indexOf("FG")]),
        three: fraction(item.stats[labels.indexOf("3PT")]), attempts: [] };
    }
  }
  const seen = new Set<string>();
  for (const play of rows(data.plays)) {
    const { id, pointsAttempted: points, scoringPlay: made } = play;
    if (play.shootingPlay !== true || (points !== 2 && points !== 3) || typeof made !== "boolean" ||
        !validId(id) || seen.has(id) || play.scoreValue !== (made ? points : 0)) continue;
    // The first participant is the shooter even when the description starts
    // with the blocker. Assists and blocks are never their own attempts.
    const playerId = row(rows(play.participants)[0]?.athlete).id;
    const period = row(play.period).number;
    if (!validId(playerId) || !players[playerId] || typeof period !== "number" ||
        !Number.isInteger(period) || period < 1 || period > 20) continue;
    const type = text(row(play.type).text);
    const clock = text(row(play.clock).displayValue);
    const distance = /\b(\d{1,2})-foot\b/.exec(text(play.text));
    const { x, y } = row(play.coordinate);
    // ESPN reports feet from the sideline, then feet upcourt from the
    // rim. Negative y is valid in the corners. Missing coordinates can be
    // very large negative sentinels. Never pin them to the rim or sideline.
    const location = typeof x === "number" && typeof y === "number" && x >= 0 && x <= 50 &&
      y >= -5.25 && y <= 88.75 ? { x, y } : null;
    seen.add(id);
    players[playerId].attempts.push({
      id, points, made, period, location, feet: distance ? Number(distance[1]) : null,
      clock: /^(?:\d{1,2}:)?\d{1,2}(?:\.\d+)?$/.test(clock) ? clock : "",
      type: type && type.length <= 70 ? type : "Field goal",
    });
  }
  for (const log of Object.values(players)) {
    // Some missed end-of-quarter heaves appear in the play log but are
    // charged to the team. Remove only explicit misses when doing so fully
    // reconciles both the FG and three-point box scores for this player.
    const counted = log.attempts.filter(s => s.made || !/\bheave\b/i.test(s.type));
    const split = (list: FieldGoal[]) => list.filter(s => s.made).length + "-" + list.length;
    if (counted.length < log.attempts.length && split(counted) === log.fg &&
        split(counted.filter(s => s.points === 3)) === log.three) log.attempts = counted;
  }
  if (!Object.values(players).some(p => p.attempts.length)) throw new Error("No shot log");
  return { game, players };
}

const pending = new Map<string, Promise<ShotFeed>>();
async function load(game: string) {
  const response = await fetch("https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=" + game, {
    credentials: "omit", redirect: "error", signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("No summary");
  return extract(row(await response.json()), game);
}

export default async function shots(req: RequestLike, res: ResponseLike) {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.statusCode = 405;
    res.setHeader("Allow", "GET");
    return res.end('{"error":"GET only"}');
  }
  const params = new URLSearchParams((req.url || "").split("?").slice(1).join("?"));
  const game = params.get("game") || "";
  if (!/^[1-9]\d{0,11}$/.test(game) || params.getAll("game").length !== 1 ||
      Array.from(params.keys()).some(name => name !== "game")) {
    res.statusCode = 400;
    return res.end('{"error":"Invalid game"}');
  }
  try {
    const promise = pending.get(game) ?? load(game).finally(() => pending.delete(game));
    pending.set(game, promise);
    const body = await promise;
    res.setHeader("Cache-Control", "public, max-age=300, s-maxage=3600, stale-while-revalidate=3600");
    res.end(JSON.stringify(body));
  } catch {
    res.statusCode = 503;
    res.end('{"error":"Shot log unavailable"}');
  }
}
