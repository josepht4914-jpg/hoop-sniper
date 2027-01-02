export function instant(value: unknown): number {
  return typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    ? Date.parse(value) : NaN;
}

// Treat invalid responses as failure of that feed. The schedule and the picks
// can recover independently. Never cache a broken card or report a false zero.
type Row = Record<string, unknown>;
export const isRow = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const number = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const count = (value: unknown): value is number => number(value) && Number.isInteger(value) && value >= 0;
const optionalText = (value: unknown) => value == null || typeof value === "string";

// Older servers can mark a zero placeholder or a tie as a final. Don't
// manufacture a winner in either the schedule or the matchup detail page.
export function confirmedScore(game: Row): Row {
  if (game.isFinal && !(count(game.homeScore) && count(game.awayScore) &&
      game.homeScore > 0 && game.awayScore > 0 && game.homeScore !== game.awayScore)) {
    return { ...game, isFinal: false };
  }
  return game;
}

export function scheduleGame(row: unknown) {
  const team = (item: unknown) => isRow(item) && text(item.abbreviation) && text(item.name);
  const score = (value: unknown) => value == null || count(value);
  if (!isRow(row) || !text(row.id) || !text(row.date) || !Number.isFinite(Date.parse(row.date)) ||
      !team(row.awayTeam) || !team(row.homeTeam) || typeof row.isFinal !== "boolean" ||
      !score(row.awayScore) || !score(row.homeScore) || !optionalText(row.summaryPreview) ||
      (row.series != null && !(isRow(row.series) && count(row.series.gameNumber) &&
        optionalText(row.series.leaderAbbr) && optionalText(row.series.description)))) {
    throw new Error("Invalid schedule row");
  }
  return confirmedScore(row);
}

// Allow at most one displayed decimal's rounding error. A push is
// never a qualifying pick, even if an upstream payload assigns an edge.
function consistentEdge(edge: number, expected: number) {
  return Math.sign(edge) === Math.sign(expected) && Math.abs(edge - expected) <= 0.05 + 1e-9;
}

function validPick(row: unknown) {
  return isRow(row) && text(row.gameId) && text(row.playerId) && text(row.playerName) &&
    text(row.gameLabel) && typeof row.teamAbbr === "string" && text(row.stat) &&
    ["points","rebounds","assists","threes","pra"].includes(row.stat) &&
    text(row.strengthTier) && ["strong","moderate","lean"].includes(row.strengthTier) &&
    number(row.bookLine) && row.bookLine > 0 && number(row.edge) &&
    ((row.side === "over" && row.edge > 0) || (row.side === "under" && row.edge < 0)) &&
    number(row.modelMid) && consistentEdge(row.edge, row.modelMid - row.bookLine) &&
    number(row.modelLow) && number(row.modelHigh) && number(row.score) &&
    count(row.expertAgree) && count(row.expertDisagree) && optionalText(row.bookSource) &&
    optionalText(row.expertTopRationale) && optionalText(row.headshotUrl);
}

function validLine(row: unknown) {
  if (!isRow(row) || !text(row.gameId) || !text(row.gameLabel) || !/^\S+ @ \S+$/.test(row.gameLabel) ||
      !number(row.bookLine) || !number(row.modelValue) || !number(row.edge) || !number(row.score) ||
      !optionalText(row.rationale)) return false;
  if (row.market === "total") return row.bookLine > 0 && consistentEdge(row.edge, row.modelValue - row.bookLine) &&
    ((row.side === "over" && row.edge > 0) || (row.side === "under" && row.edge < 0));
  if (row.side !== "home" && row.side !== "away") return false;
  if (row.market === "spread") return consistentEdge(row.edge, row.modelValue + row.bookLine) &&
    (row.side === "home" ? row.edge > 0 : row.edge < 0);
  return row.market === "moneyline" && row.bookLine > 0 && row.bookLine < 1 &&
    row.modelValue >= 0 && row.modelValue <= 1;
}

export function checkedBoard(raw: unknown, schedule: boolean) {
  if (!isRow(raw) || raw.error || !Array.isArray(raw.data)) throw new Error("Invalid game feed");
  if (schedule) return { ...raw, data: raw.data.map(scheduleGame) };
  if (!raw.data.every(validPick) || (raw.gameBets !== undefined && !Array.isArray(raw.gameBets)) ||
      (raw.totalQualifying != null && !count(raw.totalQualifying)) ||
      (raw.totalQualifyingGames != null && !count(raw.totalQualifyingGames))) throw new Error("Invalid picks");
  const lines: unknown[] = raw.gameBets ?? [];
  // Older snapshots can still contain a spread-derived moneyline without
  // a real quote. Keep the other markets intact, including zero spreads.
  const gameBets = lines.filter(line => !(isRow(line) && line.market === "moneyline" &&
    (!text(line.bookSource) || line.bookSource === "implied" ||
      (text(line.rationale) && /spread-implied/i.test(line.rationale)))));
  if (!gameBets.every(validLine)) throw new Error("Invalid game line");
  return { ...raw, gameBets,
    totalQualifyingGames: gameBets.length === lines.length ? raw.totalQualifyingGames : gameBets.length };
}

// A price tied to a different game or a malformed quote must never feed
// the comparison panel or be retained as a healthy five-minute cache hit.
export function checkedLines(raw: unknown, gameId: string) {
  const invalid = () => new Error("Current lines unavailable");
  if (!isRow(raw) || raw.stale || raw.error || !isRow(raw.data) || raw.data.gameId !== gameId) throw invalid();
  const data = raw.data;
  const abbr = (value: unknown) => text(value) ? value.trim().toUpperCase() : undefined;
  const home = abbr(data.homeTeam), away = abbr(data.awayTeam);
  function quotes(items: unknown, market: "spread" | "total" | "h2h" | "player", playerId?: string) {
    if (items === undefined) return [];
    if (!Array.isArray(items)) throw invalid();
    return items.map((q: unknown) => {
      if (!isRow(q) || !text(q.book) || !number(q.line) ||
          (q.isAlternate != null && typeof q.isAlternate !== "boolean")) throw invalid();
      if (market === "player") {
        if (!text(q.market) || !q.market.startsWith("player_") || q.line <= 0 ||
            !optionalText(q.playerName) || (q.playerId != null && q.playerId !== playerId)) throw invalid();
        return q;
      }
      if (q.market !== market) throw invalid();
      if (market === "total") {
        if (q.line <= 0) throw invalid();
        return q;
      }
      const team = abbr(q.team);
      if (!team || (home && away && team !== home && team !== away)) throw invalid();
      if (market === "h2h" && Math.abs(q.line) < 100) throw invalid();
      return { ...q, team };
    });
  }
  if (data.playerProps !== undefined && !isRow(data.playerProps)) throw invalid();
  const playerProps = Object.fromEntries(Object.entries(data.playerProps ?? {}).map(([id, rows]) =>
    [id, quotes(rows, "player", id)]));
  return { ...raw, data: { ...data, playerProps, spread: quotes(data.spread, "spread"),
    total: quotes(data.total, "total"), h2h: quotes(data.h2h, "h2h") } };
}
