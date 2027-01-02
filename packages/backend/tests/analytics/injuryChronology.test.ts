import prisma from "../../src/db";
import { isCurrentMatchupInjury } from "../../src/services/analytics/matchupAnalyzer";
import { ingestNbaInjuries } from "../../src/services/ingest/nbaInjuries";
import { refreshInjuries, type ScheduledGame } from "../../src/services/scheduledMatchups";

const now = Date.parse("2026-12-23T23:00:00Z");
const tip = new Date("2026-12-24T02:00:00Z"); // Dec 23 in Eastern time
const player = { id: "p", firstName: "A", lastName: "Test", team: { name: "Boston Celtics" } };
const feed = (status: string, date: string, returnDate?: string, shortComment?: string) =>
  Response.json({ injuries: [{ displayName: player.team.name, injuries: [{
    athlete: { displayName: "A Test" }, status, date, details: { returnDate }, shortComment,
  }] }] });

beforeEach(() => {
  jest.useFakeTimers({ now });
  jest.spyOn(prisma.player, "findMany").mockResolvedValue([player] as never);
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it("preserves the pre-tip status across tip and renews unchanged injuries at most daily", async () => {
  const rows = [{ id: "old", playerId: "p", status: "questionable", note: null as string | null,
    reportedAt: new Date(now - 3600_000) }];
  const latest = () => [...rows].sort((a, b) => +b.reportedAt - +a.reportedAt)[0];
  jest.spyOn(prisma, "$queryRaw").mockImplementation(() => Promise.resolve([latest()]) as never);
  const create = jest.spyOn(prisma.injuryReport, "create").mockImplementation(({ data }) => {
    const row = { ...data, id: "new" } as typeof rows[number];
    rows.push(row);
    return Promise.resolve(row) as never;
  });
  const touch = jest.spyOn(prisma.injuryReport, "updateMany").mockResolvedValue({ count: 1 });
  const fetchImpl = async () => feed("Out", "2026-12-16T12:00:00Z", "2026-12-20");
  await ingestNbaInjuries({ fetchImpl });
  expect(latest()).toMatchObject({ status: "out", reportedAt: new Date(now) });
  jest.advanceTimersByTime(60_000);
  await ingestNbaInjuries({ fetchImpl });
  expect(create).toHaveBeenCalledTimes(1);
  const renew = jest.spyOn(prisma.injuryReport, "createMany").mockResolvedValue({ count: 1 });
  jest.setSystemTime(+tip + 1000);
  await ingestNbaInjuries({ fetchImpl });
  expect(touch).not.toHaveBeenCalled();
  expect(renew).not.toHaveBeenCalled();
  jest.setSystemTime(now + 86_400_000);
  await ingestNbaInjuries({ fetchImpl });
  expect(renew).toHaveBeenCalledWith({ data: [expect.objectContaining({
    playerId: "p", status: "out", reportedAt: new Date(now + 86_400_000),
  })] });
  expect(touch).not.toHaveBeenCalled();

});

it("keeps a listed OUT player off the court until a newer status clears them", () => {
  const returnDate = "2026-12-20";
  expect(isCurrentMatchupInjury({ status: "out", returnDate }, tip)).toBe(true);
  expect(isCurrentMatchupInjury({ status: "active", returnDate: null }, tip)).toBe(false);
  expect(isCurrentMatchupInjury({ status: "probable", returnDate: null }, tip)).toBe(false);
  expect(isCurrentMatchupInjury({ status: "day_to_day", returnDate }, tip)).toBe(false);
  expect(isCurrentMatchupInjury({ status: "day_to_day", returnDate: "2026-12-23" }, tip)).toBe(true);
});

it("refreshes a day-to-day return date change or removal, ignoring same-day editorial changes", async () => {
  const game: ScheduledGame = {
    id: "game", tip: +tip, teams: ["boston celtics", "new york knicks"], codes: ["BOS", "NYK"],
    generatedAt: now, pregamePass: 0, scorePass: 0,
  };
  const history = jest.spyOn(prisma, "$queryRaw").mockResolvedValue([]);
  jest.spyOn(prisma.injuryReport, "create").mockResolvedValue({ id: "p" } as never);
  const source = jest.spyOn(global, "fetch");
  async function fingerprint(returnDate?: string, comment?: string) {
    source.mockResolvedValueOnce(feed("Day-to-day", "2026-12-16T12:00:00Z", returnDate, comment));
    return (await refreshInjuries([game], false)).get(game.id);
  }
  game.injuryKey = await fingerprint("2026-12-23");
  expect(game.injuryKey).toBeDefined();
  expect(await fingerprint("2026-12-23T12:00:00Z", "New comment")).toBeUndefined();
  expect(history).toHaveBeenCalledTimes(1);
  const delayed = await fingerprint("2026-12-24");
  expect(delayed).toBeDefined();
  expect(delayed).not.toBe(game.injuryKey);
  game.injuryKey = delayed;
  expect(await fingerprint()).toBeDefined();
  expect(history).toHaveBeenCalledTimes(3);
});
