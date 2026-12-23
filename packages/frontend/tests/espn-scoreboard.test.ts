import { expect, it } from "bun:test";
import { parseScoreboard, scoreboardDay } from "../src/lib/espnScoreboard";

const game = {
  id: "401910169", date: "2026-12-23T00:00Z",
  competitions: [{ competitors: [
    { homeAway: "home", team: { abbreviation: "WSH" }, score: "109" },
    { homeAway: "away", team: { abbreviation: "TOR" }, score: "102" },
  ] }],
  status: { type: { state: "post", completed: true, shortDetail: "Final" } },
};
const day = "20261222";

it("uses Eastern dates across midnight in both winter and summer", () => {
  expect(scoreboardDay(new Date("2026-12-23T04:59Z"))).toBe(day);
  expect(scoreboardDay(new Date("2026-12-23T05:00Z"))).toBe("20261223");
  expect(scoreboardDay(new Date("2026-06-23T03:59Z"))).toBe("20260622");
  expect(scoreboardDay(new Date("2026-06-23T04:00Z"))).toBe("20260623");
});

it("keeps away/home scores, rejects invalid IDs and wrong dates, and deduplicates", () => {
  const rows = parseScoreboard({ events: [
    game, game, null, { ...game, id: "1?redirect" }, { ...game, id: "1234567890123" },
    { ...game, id: "2", date: "2026-12-23T05:00Z" },
  ] }, day);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    id: game.id, away: "TOR", awayScore: 102, home: "WSH", homeScore: 109, status: "Final",
  });
});

it("retains live zeroes but never prints placeholder scores before tip", () => {
  const live = { ...game, id: "3", status: { type: { state: "in", shortDetail: "1st" } },
    competitions: [{ competitors: game.competitions[0].competitors.map(t => ({ ...t, score: "0" })) }] };
  const pre = { ...game, status: { type: { state: "pre", name: "STATUS_SCHEDULED" } } };
  const rows = parseScoreboard({ events: [live, pre] }, day);
  expect(rows[0].awayScore).toBe(0);
  expect(rows[1].homeScore).toBeNull();
  expect(rows[1].status).toBe("7:00 PM ET");
});

it("distinguishes stale or malformed responses from a valid empty list", () => {
  expect(() => parseScoreboard({ events: [game] }, "20261223")).toThrow();
  expect(() => parseScoreboard({ events: [{ ...game, competitions: [] }] }, day)).toThrow();
  expect(() => parseScoreboard({}, day)).toThrow();
  expect(parseScoreboard({ events: [] }, day)).toEqual([]);
});

it("rejects impossible NBA finals while preserving in-progress ties and other usable games", () => {
  const scores = (home: string, away: string) => ({
    ...game, id:"403", competitions:[{competitors:game.competitions[0].competitors.map(t =>
      ({...t, score:t.homeAway === "home" ? home : away}))}],
  });
  for (const invalid of [scores("0","0"), scores("101","101"), scores("0","98"), scores("104","0")]) {
    expect(() => parseScoreboard({events:[invalid]}, day)).toThrow("No current scoreboard data");
    expect(parseScoreboard({events:[invalid,game]}, day).map(g => g.id)).toEqual([game.id]);
  }
  const inProgress = {...scores("109","109"), status:{type:{state:"in",completed:false,shortDetail:"OT"}}};
  expect(parseScoreboard({events:[inProgress]}, day)[0]).toMatchObject({homeScore:109,awayScore:109,status:"OT"});
});

it("moves between calendar days across short, long and year-end Eastern days", () => {
  // Spring and autumn clock changes make adding 24 hours unreliable.
  expect(scoreboardDay(new Date("2026-03-08T05:10Z"), -1)).toBe("20260307");
  expect(scoreboardDay(new Date("2026-03-09T03:50Z"), 1)).toBe("20260309");
  expect(scoreboardDay(new Date("2026-11-01T04:10Z"), 1)).toBe("20261102");
  expect(scoreboardDay(new Date("2026-11-02T04:30Z"), -1)).toBe("20261031");
  expect(scoreboardDay(new Date("2027-01-01T01:00Z"), 1)).toBe("20270101");
});
