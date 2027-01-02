import { PrismaClient, type Prisma } from "@prisma/client";
import { recomputeTeamScheduleContext } from "../../src/services/analytics/scheduleContext";
import { reconcileExpertPicks } from "../../src/services/consensus/expertSourceAccuracy";
import { reconcilePlayerPropPredictions } from "../../src/services/analytics/playerPropCalibration";
import { reconcilePredictions } from "../../src/services/analytics/calibration";
import { computeAllowedRatesAgainst, projectAllStats } from "../../src/services/analytics/matchupAnalyzer";

const tip = new Date("2025-04-15T00:00:00.000Z");
const now = new Date("2025-04-14T00:00:00.000Z");
const expected = { points: 121, rebounds: 54, assists: 34, threes: 15.8, sample: 5 };

afterEach(() => { jest.restoreAllMocks(); });

test("one bound aggregate uses the tip-relative 45-day window and stops at the earlier of now and tip", async () => {
  const query = jest.fn().mockResolvedValue([expected]);
  const db = { $queryRaw: query } as unknown as Pick<PrismaClient, "$queryRaw">;
  const clock = jest.spyOn(Date, "now").mockReturnValue(+now);
  const team = "team's id";
  expect(await computeAllowedRatesAgainst(db, team, tip)).toEqual(expected);
  expect(query).toHaveBeenCalledTimes(1);
  const [parts, ...values] = query.mock.calls[0];
  expect(parts.join("")).not.toContain(team);
  expect(values).toContain(team);
  expect(values.slice(-2)).toEqual(["2025-03-01T00:00:00.000Z", now.toISOString()]);
  clock.mockReturnValue(+tip + 60_000);
  await computeAllowedRatesAgainst(db, team, tip);
  expect(query.mock.calls[1].slice(-2)).toEqual(["2025-03-01T00:00:00.000Z", tip.toISOString()]);
});

function assistFactors(sample: number) {
  const contributor = {
    playerId: "p", baselinePpg: 20, assistsPerGame: 8,
    recent: { sample: 0, points: { cvL10: 0 }, assists: { cvL10: 0 } },
  } as Parameters<typeof projectAllStats>[0];
  return projectAllStats(contributor, {}, undefined, null, { opponentAllowed: { ...expected, sample } })
    .find(p => p.stat === "assists")!.factors.map(f => f.label);
}

test("the opponent adjustment still requires at least five qualifying games", () => {
  expect(assistFactors(4)).not.toContain("Opponent leaks this stat");
  expect(assistFactors(5)).toContain("Opponent leaks this stat");
});

// Only use the local PostgreSQL service in CI. Within the transaction,
// shadow all three tables with temporary fixtures that expire on commit.
function localTestUrl() {
  if (process.env.CI !== "true" || process.env.NODE_ENV !== "test") return;
  const raw = process.env.DATABASE_URL ?? "";
  if (/^postgresql:\/\/[^@/?#]+@localhost:5432\/lfg_basketball_test\?schema=public$/.test(raw)) return raw;
}
const url = localTestUrl();
const integration = url ? test : test.skip;

integration("PostgreSQL rejects traded, missing and partial lineups before averaging each opponent once", async () => {
  const db = new PrismaClient({ datasourceUrl: url! });
  const clock = jest.spyOn(Date, "now").mockReturnValue(+now);
  try {
    await db.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL search_path TO pg_temp`;
      await tx.$executeRaw`CREATE TEMP TABLE games (
        id text PRIMARY KEY, date timestamp, home_team_id text, away_team_id text, home_score int, away_score int
      ) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE players (id text PRIMARY KEY, team_id text) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE player_game_logs (
        game_id text, player_id text, minutes float8, points int, rebounds int, assists int, threes_made int
      ) ON COMMIT DROP`;
      await tx.$executeRaw`INSERT INTO players VALUES
        ('h','H'), ('a','A'), ('mate','A'), ('switched','H'), ('traded','X'), ('unsigned',NULL)`;
      await tx.$executeRaw`INSERT INTO games VALUES
        ('one','2025-04-01','H','A',100,120),
        ('two','2025-04-02','H','A',100,120),
        ('three','2025-04-03','H','A',100,120),
        ('four','2025-04-04','H','A',100,120),
        ('boundary','2025-03-01','A','H',125,100),
        ('old','2025-02-28 23:59:59.999','H','A',100,120),
        ('at-now','2025-04-14','H','A',100,120),
        ('at-tip','2025-04-15','H','A',100,120),
        ('tie','2025-04-05','H','A',100,100),
        ('unfinished','2025-04-05','H','A',100,NULL),
        ('missing','2025-04-06','H','A',100,120),
        ('partial','2025-04-07','H','A',100,120),
        ('swapped','2025-04-08','H','A',100,120),
        ('third','2025-04-09','H','A',100,120),
        ('null-team','2025-04-10','H','A',100,120)`;
      await tx.$executeRaw`INSERT INTO player_game_logs
        SELECT id, 'h', 30, 100, 38, 24, 11 FROM games WHERE id <> 'missing'`;
      await tx.$executeRaw`INSERT INTO player_game_logs
        SELECT id, 'a', 30, CASE id WHEN 'tie' THEN 100 WHEN 'partial' THEN 119
          WHEN 'swapped' THEN 100 ELSE 120 END, 55, 35, 16 FROM games WHERE id <> 'boundary'`;
      await tx.$executeRaw`INSERT INTO player_game_logs VALUES
        ('boundary','a',30,80,22,15,10), ('boundary','mate',20,45,28,15,5),
        ('one','traded',0,0,0,0,0),
        ('swapped','switched',15,20,1,1,1),
        ('third','traded',15,0,9,5,0), ('null-team','unsigned',15,0,9,5,0)`;
      expect(await computeAllowedRatesAgainst(tx, "H", tip)).toEqual(expected);
      expect(await computeAllowedRatesAgainst(tx, "A", tip)).toEqual({
        points: 100, rebounds: 38, assists: 24, threes: 11, sample: 5,
      });
      expect(await computeAllowedRatesAgainst(tx, "X", tip)).toEqual({
        points: 0, rebounds: 0, assists: 0, threes: 0, sample: 0,
      });
      expect((await computeAllowedRatesAgainst(tx, "H", new Date(+tip + 1))).sample).toBe(4);
      clock.mockReturnValue(+tip + 60_000);
      expect((await computeAllowedRatesAgainst(tx, "H", tip)).sample).toBe(6);
    });
  } finally {
    await db.$disconnect();
  }
});

// Count actual Prisma statements, including its separate relation fetch,
// rather than equating one ORM method with a single database request.
integration("500 pending forecasts use at most two SELECTs and a second pass writes nothing", async () => {
  const db = new PrismaClient({ datasourceUrl: url!, log: [{ level: "query", emit: "event" }] });
  const statements: string[] = [];
  db.$on("query", event => statements.push(event.query));
  const rollback = new Error("End isolated grading fixture");
  try {
    await expect(db.$transaction(async tx => {
      expect(await tx.matchupPrediction.count()).toBe(0);
      await tx.team.createMany({ data: ["HQ", "AQ"].map(id => ({
        id, externalId: id, name: id, abbreviation: id,
      })) });
      const games = Array.from({ length: 500 }, (_, i) => ({
        id: "batch" + i, externalId: "batch" + i, date: tip, homeTeamId: "HQ", awayTeamId: "AQ",
        homeScore: i === 0 ? 111 : null, awayScore: i === 0 ? 107 : null,
      }));
      await tx.game.createMany({ data: games });
      await tx.matchupPrediction.createMany({ data: games.map(g => ({
        gameId: g.id, predictedAt: now, predictedTotal: 219,
        predictedHomeMargin: 5, predictedHomeWinProb: 0.6,
      })) });
      for (const reconciled of [1, 0]) {
        statements.length = 0;
        expect(await reconcilePredictions(tx)).toEqual({ reconciled, pending: 499, skipped: 0 });
        const reads = statements.filter(q => /^SELECT /i.test(q)).length;
        expect(reads).toBeGreaterThan(0);
        expect(reads).toBeLessThanOrEqual(2);
        expect(statements.filter(q => /^UPDATE /i.test(q))).toHaveLength(reconciled);
        console.log("Grading read count", reads, "updates", reconciled);
      }
      expect(await tx.matchupPrediction.findUnique({ where: { gameId: "batch0" } })).toMatchObject({
        actualTotal: 218, actualHomeMargin: 4, actualHomeWon: true,
      });
      throw rollback;
    }, { timeout: 15_000 })).rejects.toBe(rollback);
  } finally {
    await db.$disconnect();
  }
}, 20_000);

integration("expert grading honors a price edit between the box-score read and the conditional update", async () => {
  const db = new PrismaClient({ datasourceUrl: url! });
  const rollback = new Error("End isolated price fixture");
  try {
    await expect(db.$transaction(async tx => {
      expect(await tx.expertPick.count()).toBe(0);
      await tx.team.createMany({ data: ["EH", "EA"].map(id => ({
        id, externalId: id, name: id, abbreviation: id,
      })) });
      const gameId = "price-game", playerId = "price-player";
      await tx.game.create({ data: {
        id: gameId, externalId: gameId, date: tip, homeTeamId: "EH", awayTeamId: "EA", homeScore: 111, awayScore: 107,
      } });
      await tx.player.create({ data: { id: playerId, externalId: playerId, firstName: "Test", lastName: "Player" } });
      await tx.playerGameLog.create({ data: {
        gameId, playerId, minutes: 30, points: 20, rebounds: 7, assists: 4, threesMade: 2,
        fgMade: 8, fgAttempted: 14, ftMade: 2, ftAttempted: 2,
      } });
      const { id } = await tx.expertPick.create({ data: {
        gameId, playerId, playerNameRaw: "Test Player", stat: "points", source: "test",
        side: "over", line: 19.5, fetchedAt: now,
      } });
      // Inject a deterministic competing edit between two real SQL statements.
      const changed = {
        game: tx.game, playerGameLog: tx.playerGameLog,
        expertPick: {
          findMany: (args: Prisma.ExpertPickFindManyArgs) => tx.expertPick.findMany(args),
          updateMany: async (args: Prisma.ExpertPickUpdateManyArgs) => {
            await tx.expertPick.update({ where: { id }, data: { line: 21.5 } });
            return tx.expertPick.updateMany(args);
          },
        },
      } as unknown as PrismaClient;
      expect((await reconcileExpertPicks(changed)).reconciled).toBe(0);
      expect(await tx.expertPick.findUnique({ where: { id } })).toMatchObject({ line: 21.5, reconciledAt: null });
      expect((await reconcileExpertPicks(tx as unknown as PrismaClient)).reconciled).toBe(1);
      expect(await tx.expertPick.findUnique({ where: { id } })).toMatchObject({ actualValue: 20, hit: false });
      throw rollback;
    })).rejects.toBe(rollback);
  } finally {
    await db.$disconnect();
  }
});

integration("a day-20 box correction updates only the wrong grade and leaves a repeat read idle", async () => {
  const db = new PrismaClient({ datasourceUrl: url!, log: [{ level: "query", emit: "event" }] });
  const statements: string[] = [];
  db.$on("query", e => statements.push(e.query));
  const rollback = new Error("Isolated grade correction fixture");
  const played = new Date(Date.now() - 20 * 86400000);
  try {
    await expect(db.$transaction(async tx => {
      await tx.team.createMany({ data: ["TH", "TA"].map(id => ({ id, name: id, externalId: id, abbreviation: id })) });
      await tx.game.create({ data: { id: "late", externalId: "late", homeTeamId: "TH", awayTeamId: "TA",
        date: played, homeScore: 100, awayScore: 99 } });
      await tx.player.create({ data: { id: "late-p", externalId: "late-p", firstName: "Test", lastName: "Player" } });
      const keys = { gameId: "late", playerId: "late-p" };
      await tx.playerGameLog.create({ data: { ...keys, points: 21, rebounds: 3, assists: 5, threesMade: 4,
        minutes: 32, fgMade: 8, fgAttempted: 15, ftMade: 1, ftAttempted: 1 } });
      await tx.playerPropPrediction.createMany({ data: ["points", "pra"].map(stat => ({
        ...keys, stat, predictedLow: 18, predictedMid: 22, predictedHigh: 26, baseline: 20, minutesPerGame: 30,
        predictedAt: new Date(+played - 3600000), bookLine: 20.5, leaning: "over", dnp: false,
        actualValue: stat === "points" ? 19 : 29, hitOver: stat === "pra",
        reconciledAt: new Date(+played + 5 * 3600000),
      })) });
      const client = tx as unknown as PrismaClient;
      const window = { sinceDate: played, through: played };
      expect((await recomputeTeamScheduleContext(client, window)).rowsWritten).toBe(2);
      expect((await recomputeTeamScheduleContext(client, window)).rowsWritten).toBe(0);
      expect((await reconcilePlayerPropPredictions(client)).reconciled).toBe(1);
      expect(await tx.playerPropPrediction.findFirst({ where: { ...keys, stat: "points" } }))
        .toMatchObject({ actualValue: 21, hitOver: true, predictedMid: 22 });
      statements.length = 0;
      expect((await reconcilePlayerPropPredictions(client)).reconciled).toBe(0);
      expect(statements.some(q => /^UPDATE|FROM "public"\."player_game_logs"/.test(q))).toBe(false);
      throw rollback;
    })).rejects.toBe(rollback);
  } finally { await db.$disconnect(); }
});
