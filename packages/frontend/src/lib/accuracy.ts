type Quote = { captured: string; homeLine: number; book: string };
export type Market = "winner" | "experimental" | "spread";
export type GameRecord = {
  id: string; tip: string; home: string; away: string;
  homeWin: number; captured: string;
  spread?: Quote & { side: "home" | "away" };
  experimental?: Quote & { margin: number; observed: string; homeWin: number };
  final?: { home: number; away: number };
  void?: boolean;
};
export type History = {
  season: string; checked: string; started: string; stale: boolean;
  volatile: boolean; games: GameRecord[];
};
const time = (s: string) => typeof s === "string" && Number.isFinite(Date.parse(s));
const points = (n: number) => Number.isSafeInteger(n) && n >= 50 && n <= 300;
const prob = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;
function validGame(g: GameRecord) {
  if (!g || typeof g.id !== "string" || !/^[1-9]\d{0,11}$/.test(g.id) || !time(g.tip) || !prob(g.homeWin) ||
      ![g.home, g.away].every(t => /^[A-Z]{2,4}$/.test(t)) || g.home === g.away) return false;
  const before = (s: string) => time(s) && Date.parse(s) < Date.parse(g.tip);
  const quote = (q: Quote) => before(q.captured) && Number.isFinite(q.homeLine) &&
    typeof q.book === "string" && q.book.trim().length > 0;
  return before(g.captured) && (!g.final || (points(g.final.home) && points(g.final.away) &&
    g.final.home !== g.final.away && !g.void)) &&
    (!g.spread || (quote(g.spread) && ["home", "away"].includes(g.spread.side))) &&
    (!g.experimental || (quote(g.experimental) && Number.isFinite(g.experimental.margin) &&
      prob(g.experimental.homeWin) && before(g.experimental.observed) &&
      Date.parse(g.experimental.observed) <= Date.parse(g.experimental.captured) &&
      Date.parse(g.experimental.captured) - Date.parse(g.experimental.observed) <= 60_000));
}
export function checkedHistory(data: History) {
  if (!data || !time(data.checked) || !time(data.started) || !/^\d{4}-\d{2}$/.test(data.season) ||
      !Array.isArray(data.games) || !data.games.every(validGame) ||
      data.games.some(g => g.final && Date.parse(g.tip) >= Date.parse(data.checked)) ||
      new Set(data.games.map(g => g.id)).size !== data.games.length) throw Error("Incomplete history");
  return data;
}

type Result = "Won" | "Lost" | "Push" | "Pending" | "Pass" | "Void" | "No line";
export type Grade = { result: Result; pick?: string; note?: string; captured?: string };
const signed = (n: number) => n > 0 ? "+" + n : String(n);

export function grade(g: GameRecord, market: Market): Grade {
  if (g.void) return { result: "Void" };
  const q = market === "winner" ? null : g[market];
  if (market !== "winner" && !q) return { result: "No line" };
  const side = q
    ? "margin" in q ? Math.sign(q.margin + q.homeLine) : q.side === "home" ? 1 : -1
    : Math.sign(g.homeWin - .5);
  const captured = q?.captured ?? g.captured;
  if (side === 0) return { result: "Pass", captured, note: q?.book ?? "50% each" };
  const team = side === 1 ? g.home : g.away;
  const chance = (100 * (side === 1 ? g.homeWin : 1 - g.homeWin)).toFixed(1);
  const pick = q ? team + " " + signed(side * q.homeLine) : team + " · " + chance + "%";
  const note = q ? q.book + ("margin" in q ? " · " + g.home + " margin " + signed(q.margin) : "") : "Season Elo";
  const margin = g.final ? g.final.home - g.final.away : 0;
  const cover = side * (margin + (q?.homeLine ?? 0));
  const result = !g.final ? "Pending" : cover === 0 ? "Push" : cover > 0 ? "Won" : "Lost";
  return { result, pick, note, captured };
}

export function summary(games: GameRecord[], market: Market) {
  const outcomes = games.map(g => grade(g, market).result);
  const count = (key: Result) => outcomes.filter(result => result === key).length;
  const wins = count("Won"), losses = count("Lost"), decided = wins + losses;
  return {
    wins, losses, decided, pushes: count("Push"), pending: count("Pending"),
    passes: count("Pass"), missing: count("No line"), voids: count("Void"),
    rate: decided ? (100 * wins / decided).toFixed(1) + "%" : "—",
  };
}

// Wilson score interval for the same wins and losses as the hit rate.
export function hitRateInterval({ wins, decided }: Pick<ReturnType<typeof summary>, "wins" | "decided">) {
  if (!decided) return;
  const z = 1.96, denominator = decided + z * z;
  const center = (wins + z * z / 2) / denominator;
  const radius = z * Math.sqrt(wins * (1 - wins / decided) + z * z / 4) / denominator;
  return { low: wins === 0 ? 0 : center - radius, high: wins === decided ? 1 : center + radius };
}

// Compare both estimates on identical finals. An exact book margin
// (push) and equal forecasts (pass) are still valid error observations.
export function spreadErrors(games: GameRecord[]) {
  let count = 0, elo = 0, book = 0;
  for (const { experimental, final, void: cancelled } of games) {
    if (cancelled || !final || !experimental) continue;
    const margin = final.home - final.away;
    elo += Math.abs(margin - experimental.margin);
    book += Math.abs(margin + experimental.homeLine);
    count++;
  }
  return count ? { count, elo: elo / count, book: book / count } : undefined;
}
