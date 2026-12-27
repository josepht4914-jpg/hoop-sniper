import { confirmedOut, rotationCandidates } from "../src/services/slates/rotation";
import { projectPublicGame } from "../src/services/slates/publicModel";

const out = [{ id: "1", name: "Lead guard" }, { id: "2", name: "Center" }];
const roster = out.map(p => ({ id: p.id, games: 12, line: { min: 360 } }));
const active = (id: string, min: number) => ({ id, min, basis: { recent: { games: 3 } } });
const players = [active("3", 22), active("4", 32), active("5", 30)];
function final(date: number, mins = [32, 28, 30, 30, 30, 30, 30, 30]) {
  return { date, complete: true, team: new Map(mins.map((min, i) => [String(i + 3), { min }])) };
}
const recent = [final(1), final(2), final(3)];

test("flags only confirmed absences and deduplicates reports by ID", () => {
  const flag = { ...out[0], status: "Out" };
  expect(confirmedOut([flag, flag, { ...out[1], status: "Doubtful" }])).toEqual([flag]);
});

test("uses one joint rotation, shrinks the residual and does not add minutes twice", () => {
  const candidates = rotationCandidates(players, out, roster, recent, 4);
  expect(candidates.get("3")).toEqual({ minutes: 24.5, games: 3, absences: ["Lead guard", "Center"] });
  expect(candidates.get("4")!.minutes).toBe(30.7);
  expect(candidates.get("5")!.minutes).toBe(30);
  expect(rotationCandidates(players, out.slice(0, 1), roster, recent, 4).get("3")!.minutes).toBe(24.5);
  expect(players.map(p => p.min)).toEqual([22, 32, 30]);
});

test("ignores future, duplicate, incomplete, overtime and unmatched rotations", () => {
  const present = final(1);
  present.team.delete("3");
  present.team.set("1", { min: 32 });
  const histories = [
    [final(1), final(4), final(5)],
    [final(1), final(1)],
    [final(1), { ...final(2), complete: false }],
    [final(1), final(2, [32, 28, 30, 30, 30, 30, 30, 30, 25])],
    [final(1), final(2, [30, 30, 30])],
    [present, final(2)],
  ];
  for (const boxes of histories) expect(rotationCandidates(players, out, roster, boxes, 4).size).toBe(0);
  expect(rotationCandidates(players, [], roster, recent, 4).size).toBe(0);
  expect(rotationCandidates(players, out, [], recent, 4).size).toBe(0);
  expect(rotationCandidates(players, out, roster.map(r => ({ ...r, games: 3 })), recent, 4).size).toBe(0);
  expect(rotationCandidates([{ ...players[0], basis: {} }], out, roster, recent, 4).size).toBe(0);
});

test("one anomalous appearance cannot move the candidate or inflate an already-full rotation", () => {
  const odd = final(2, [12, 48, 30, 30, 30, 30, 30, 30]);
  expect(rotationCandidates(players, out, roster, [final(1), odd], 4).get("3")!.minutes).toBe(22);
  const full = [active("3", 22), active("4", 32), ...Array.from({length: 6}, (_, i) => active(String(i + 20), 31))];
  const candidates = rotationCandidates(full, out, roster, recent, 4);
  expect(candidates.get("3")!.minutes).toBe(23.3);
  expect(full.reduce((sum, p) => sum + (candidates.get(p.id)?.minutes ?? p.min), 0)).toBeCloseTo(240);
});

test("persists absence context even with insufficient history and leaves served stats untouched", async () => {
  const game = { id: "100", tip: "2026-12-27T20:00:00Z", homeId: "8", home: "DET", awayId: "4", away: "CHI" };
  const teams = [{ id: "8", abbreviation: "DET" }, { id: "4", abbreviation: "CHI" }];
  const run = async (withReport: boolean) => {
    const fetchImpl = async (url: string) => {
      if (url.includes("byathlete")) return Response.json({
        pagination: { count: 2, pages: 1 }, requestedSeason: { year: 2027, type: { type: 2 } },
        categories: [{ name: "general", names: ["gamesPlayed", "minutes", "rebounds"] },
          { name: "offensive", names: ["points", "assists", "fieldGoalsMade", "fieldGoalsAttempted",
            "threePointFieldGoalsMade", "threePointFieldGoalsAttempted", "freeThrowsMade", "freeThrowsAttempted"] }],
        athletes: teams.map((t, i) => ({
          athlete: { id: String(i + 3), displayName: "Player " + i, teamId: t.id, status: { type: "active" } },
          categories: [{ name: "general", values: [10, 300, 30] },
            { name: "offensive", values: [120, 20, 40, 100, 20, 60, 20, i ? 10 : 25] }],
        })),
      });
      if (url.endsWith("=100")) return Response.json({
        header: { id: game.id, season: { year: 2027, type: 2 }, competitions: [{
          id: game.id, date: game.tip, status: { type: { name: "STATUS_SCHEDULED" } },
          competitors: teams.map((team, i) => ({ team, homeAway: i ? "away" : "home" })),
        }] },
        injuries: teams.map((team, i) => ({ team, injuries: i || !withReport ? [] : [
          { status: "Out", athlete: { id: "1", displayName: "Lead guard" } },
        ] })),
      });
      return new Response(null, { status: 404 });
    };
    return projectPublicGame(game, { now: new Date("2026-12-27T15:00:00Z"), fetchImpl: fetchImpl as typeof fetch });
  };
  const [home, away] = await run(true);
  expect(home.basis.out).toEqual(["Lead guard"]);
  expect(home.basis.rotation).toBeUndefined();
  expect(home.basis.shots).toEqual({ fga: 10, fgm: 4, tpa: 6, tpm: 2, fta: 2.5 });
  expect(away.basis.out).toEqual([]);
  expect(away.basis.shots).toBeUndefined(); // impossible FTM > FTA
  expect({ ...home, basis: { ...home.basis, out: [] } }).toEqual((await run(false))[0]);
});
