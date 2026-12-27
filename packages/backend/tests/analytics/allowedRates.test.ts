import { PrismaClient } from "@prisma/client";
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
