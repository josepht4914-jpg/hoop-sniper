import { buildAtomXml } from "../../src/routes/feed";
import type { BestBet, BestGameBet } from "../../src/services/bestBets/computeBestBets";

jest.mock("../../src/db", () => ({ __esModule: true, default: {} }));
const now = new Date("2026-12-27T19:00:00Z");
const pick: BestGameBet = {
  gameId: "g", gameLabel: "AWY @ HOM", market: "spread", side: "away",
  bookLine: -5.5, bookSource: "QA", modelValue: 1, edge: -4.5, score: 1, rationale: "",
  gameDate: new Date(+now + 1).toISOString(), generatedAt: now.toISOString(), observedAt: now.toISOString(),
};
const feed = (...gameBets: BestGameBet[]) => buildAtomXml({ data: [], gameBets }, now);

it("expresses home and away spreads, margins and edges in the selected team's units", () => {
  expect(feed(pick)).toContain("SPREAD AWAY +5.5");
  expect(feed(pick)).toContain("away margin -1.0 · edge +4.5");
  expect(feed({ ...pick, side: "home", modelValue: 8, edge: 2.5 })).toContain("SPREAD HOME -5.5");
  expect(feed({ ...pick, bookLine: 3, modelValue: -5, edge: -2 })).toContain("SPREAD AWAY -3.0");
  expect(feed({ ...pick, market: "total", side: "under", bookLine: 215, modelValue: 210, edge: -5 }))
    .toContain("total 210.0 · edge +5.0");
});

it("drops expired and unverified picks before applying display limits, including at tip", () => {
  const archived = { ...pick, gameId: "expired", gameDate: now.toISOString() };
  const xml = feed(...Array(6).fill(archived), pick);
  expect(xml).toContain("SPREAD AWAY +5.5");
  expect(xml).not.toContain("expired");
  expect(feed(archived, { ...pick, modelValue: null as unknown as number }, { ...pick, observedAt: undefined }, { ...pick, bookSource: "unknown" },
    { ...pick, generatedAt: pick.gameDate })).toContain("No open picks right now");
});

it("does not syndicate inconsistent selections or crash on a game in the props array", () => {
  const invalid = buildAtomXml({ data: [pick as unknown as BestBet], gameBets: [
    { ...pick, edge: 4.5 }, { ...pick, side: "home" }, { ...pick, edge: -2 },
  ] }, now);
  expect(invalid).toContain("No open picks");
});
