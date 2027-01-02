import { parsePostgameBox, fetchPostgameBox } from "../../src/services/analytics/postgameBox";

const game = { id: "111", tip: "2025-12-04T00:00:00Z", home: "CHI", away: "DET", final: { home: 105, away: 100 } };
const home = { id: "4", abbreviation: "CHI" },
  away = { id: "8", abbreviation: "DET" };

function summary(overtime = false) {
  function makeSide(team: typeof home, periods: number[]) {
    const winner = team === home;
    return {
      team,
      homeAway: winner ? "home" : "away",
      winner,
      score: winner ? "105" : "100",
      linescores: periods.map((n) => ({ displayValue: String(n) })),
    };
  }
  function players(team: typeof home) {
    const scores = [28, 23, 20, 15, 10, team === home ? 9 : 4];
    const labels = ["AST", "FG", "MIN", "TO", "PTS", "REB", "3PT", "FT", "PF", "STL", "BLK", "OREB"];
    const athletes = scores.map((score, i) => ({
      athlete: { id: team.id + i, displayName: "Player " + team.id + i },
      didNotPlay: false,
      starter: i < 5,
      stats: [
        "3",
        i === 0 ? "10-17" : "-",
        i === 0 ? "32:30" : overtime ? "47" : "42",
        "2",
        String(score),
        "4",
        i === 0 ? "6-9" : "-",
        i === 0 ? "2-2" : "-",
        "4",
        "1",
        "0",
        "2",
      ],
      reason: "",
    }));
    athletes.push({
      athlete: { id: team.id + "6", displayName: "Inactive" },
      didNotPlay: true,
      starter: false,
      stats: [],
      reason: "Coach's decision",
    });
    return { team, statistics: [{ labels, athletes }] };
  }
  function totals(team: typeof home) {
    return {
      team,
      statistics: [
        { name: "fieldGoalsMade-fieldGoalsAttempted", displayValue: "40-83" },
        { name: "threePointFieldGoalsMade-threePointFieldGoalsAttempted", displayValue: "10-28" },
        { name: "freeThrowsMade-freeThrowsAttempted", displayValue: team === home ? "15-20" : "10-20" },
        { name: "totalRebounds", displayValue: "40" },
        { name: "totalTurnovers", displayValue: "12" },
        { name: "offensiveRebounds", displayValue: "10" },
      ],
    };
  }

  return {
    header: {
      id: game.id,
      competitions: [
        {
          id: game.id,
          date: "2025-12-03T19:00:00-05:00",
          status: { type: { name: "STATUS_FINAL", completed: true, state: "post" } },
          competitors: [
            makeSide(away, overtime ? [25, 25, 25, 20, 5] : [25, 25, 25, 25]),
            makeSide(home, overtime ? [25, 25, 25, 20, 10] : [26, 26, 26, 27]),
          ],
        },
      ],
    },
    boxscore: { players: [players(away), players(home)], teams: [totals(home), totals(away)] },
  };
}

test("aligns shuffled players, teams and labels, excludes DNP stats, preserves minutes and counts", () => {
  const box = parsePostgameBox(summary(), game)!;
  expect(box.home).toMatchObject({
    team: "CHI",
    pts: 105,
    quarters: [26, 26, 26, 27],
    fgm: 40,
    fga: 83,
    tpm: 10,
    tpa: 28,
    ftm: 15,
    fta: 20,
    reb: 40,
    oreb: 10,
    turnovers: 12,
    possessions: 93.8,
  });
  expect(box.pace).toBe(93.8);
  expect(box.overtime).toBe(0);
  expect(box.players.find((p) => p.id === "80")).toMatchObject({
    team: "DET",
    min: 32.5,
    pts: 28,
    ast: 3,
    reb: 4,
    fgm: 10,
    fga: 17,
    threes: 6,
    tpa: 9,
    ftm: 2,
    fta: 2,
    fouls: 4,
    steals: 1,
    blocks: 0,
    turnovers: 2,
    dnp: false,
    starter: true,
  });
  const absent = box.players.find((p) => p.id === "86");
  expect(absent).toMatchObject({ dnp: true, reason: "Coach's decision" });
  expect(absent?.pts).toBeUndefined();
});

test("normalizes both sides to a regulation game for estimated pace", () => {
  const box = parsePostgameBox(summary(true), game)!;
  expect(box.overtime).toBe(1);
  expect(box.pace).toBe(85);
});

test("never fills missing, impossible or conflicting optional stats with zero", () => {
  const data = summary();
  data.boxscore.teams[0].statistics[0].displayValue = "40-10";
  const stats = data.boxscore.players[0].statistics[0].athletes[0].stats;
  stats[0] = "";
  stats[1] = "9-17"; // Total would be 26, not 28.
  const box = parsePostgameBox(data, game)!;
  expect(box.players.find((p) => p.id === "80")?.ast).toBeUndefined();
  expect(box.players.find((p) => p.id === "80")?.threes).toBeUndefined();
  expect(box.home.possessions).toBeUndefined();
  expect(box.pace).toBeUndefined();
  expect(box.players.find((p) => p.id === "80")?.pts).toBe(28);
});

test("does not infer regulation length from truncated quarter totals", () => {
  const data = summary();
  data.header.competitions[0].competitors[0].linescores.pop();
  const box = parsePostgameBox(data, game)!;
  expect(box.overtime).toBeUndefined();
  expect(box.pace).toBeUndefined();
});

test("incomplete linescores still require a full team's minutes and allow overtime", () => {
  const data = summary();
  data.header.competitions[0].competitors[0].linescores.pop();
  data.boxscore.players[0].statistics[0].athletes[0].stats[2] = "12";
  expect(parsePostgameBox(data, game)).toBeNull();
  const extra = summary(true);
  extra.header.competitions[0].competitors[0].linescores.pop();
  const box = parsePostgameBox(extra, game);
  expect(box).not.toBeNull();
  expect(box?.overtime).toBeUndefined();
});

test("requires a matching final game, Eastern date, participants, winner and scores", () => {
  const data = summary();
  const comp = data.header.competitions[0];
  expect(parsePostgameBox(data, { ...game, id: "112" })).toBeNull();
  expect(parsePostgameBox(data, { ...game, tip: "2025-12-04T05:00:00Z" })).toBeNull();
  expect(parsePostgameBox(data, { ...game, home: "DET", away: "CHI" })).toBeNull();
  expect(parsePostgameBox(data, { ...game, final: { home: 106, away: 100 } })).toBeNull();
  comp.competitors[0].winner = true;
  expect(parsePostgameBox(data, game)).toBeNull();
  comp.competitors[0].winner = false;
  comp.status.type.completed = false;
  expect(parsePostgameBox(data, game)).toBeNull();
  comp.status.type.completed = true;
  comp.status.type.state = "in";
  expect(parsePostgameBox(data, game)).toBeNull();
});

test("rejects partially posted or ambiguous player rows and impossible overtime", () => {
  const data = summary();
  const players = data.boxscore.players[0].statistics[0].athletes;
  players[0].stats[4] = "27";
  expect(parsePostgameBox(data, game)).toBeNull();
  players[0].stats[4] = "28";
  players[0].stats[2] = "12";
  expect(parsePostgameBox(data, game)).toBeNull();
  players[0].stats[2] = "32:30";
  players[0].athlete.id = players[1].athlete.id;
  expect(parsePostgameBox(data, game)).toBeNull();
  const extra = summary(true);
  const lines = extra.header.competitions[0].competitors[0].linescores;
  lines[3].displayValue = "21";
  lines[4].displayValue = "4";
  expect(parsePostgameBox(extra, game)).toBeNull();
});

test("only requests valid ESPN IDs, never throws on feed failure, exposes a retryable result", async () => {
  const fetcher = jest
    .fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ ok: false })
    .mockResolvedValueOnce({ ok: true, json: async () => summary() });
  expect(await fetchPostgameBox({ ...game, id: "111&other=1" }, fetcher)).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++) expect(await fetchPostgameBox(game, fetcher)).toBeNull();
  expect((await fetchPostgameBox(game, fetcher))?.home.pts).toBe(105);
  expect(fetcher).toHaveBeenCalledWith(
    "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/summary?event=111",
    expect.objectContaining({ redirect: "error" }),
  );
});
