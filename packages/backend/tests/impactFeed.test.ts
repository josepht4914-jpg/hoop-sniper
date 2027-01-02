import { Prisma } from "@prisma/client";
import prisma from "../src/db";
import { computeImpactValueFromBpm, refreshImpactValuesFromBpm } from "../src/services/ingest/nbaAdvancedPlayerStats";

const row = (name: string, bpm: string, games = "70") =>
  `<tr><td data-stat="name_display">${name}</td><td data-stat="games">${games}</td>
  <td data-stat="mp">2450</td><td data-stat="bpm">${bpm}</td></tr>`;
const refresh = (...rows: string[]) => refreshImpactValuesFromBpm({
  fetchImpl: async () => new Response(`<table id="advanced">${rows.join("")}</table>`),
});
function roster(...names: string[]) {
  jest.spyOn(prisma.player, "findMany").mockResolvedValue(names.map((lastName, i) => ({
    id: String(i), firstName: "Test", lastName, impactValue: 32,
  })) as never);
  return jest.spyOn(prisma.player, "update").mockResolvedValue({} as never);
}
afterEach(() => jest.restoreAllMocks());

it("bounds impact and ignores invalid, ambiguous and unchanged measurements", async () => {
  const update = roster("Star", "Other", "Incomplete", "Same", "Same Jr.");
  const result = await refresh(row("Test Star", "12"), row("Test Other", "2"), row("Test Incomplete", ""),
    row("Test Same", "8"), row("Test Incomplete", "6", "0"));
  expect(result).toMatchObject({ rowsMatched: 2, playersUpdated: 1 });
  expect(update).toHaveBeenCalledWith({ where: { id: "0" }, data: { impactValue: 100 }, select: { id: true } });
  expect(computeImpactValueFromBpm(Infinity, 30, 25)).toBe(0);
});

it("cannot give a junior the senior's impact when the source includes both", async () => {
  const update = roster("Same Jr.", "Other");
  const result = await refresh(row("Test Same Sr.", "8"), row("Test Same Jr.", "2"),
    row("Test Same Sr.", "7"), row("Test Other", "2"));
  expect(result.rowsMatched).toBe(1);
  expect(update).not.toHaveBeenCalled();
});

it("stops on the first denied write and does not mark a partial batch successful", async () => {
  const denied = new Prisma.PrismaClientInitializationError("quota exceeded", "6", "P1001");
  const update = roster("One", "Two").mockRejectedValueOnce(denied);
  await expect(refresh(row("Test One", "4"), row("Test Two", "6"))).rejects.toBe(denied);
  expect(update).toHaveBeenCalledTimes(1);
});
