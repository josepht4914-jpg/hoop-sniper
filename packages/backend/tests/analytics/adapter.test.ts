import { SampleCsvAdapter } from "../../src/adapters/SampleCsvAdapter";
import { SampleJsonAdapter } from "../../src/adapters/SampleJsonAdapter";

describe("SampleCsvAdapter", () => {
  const adapter = new SampleCsvAdapter();

  it("should parse games CSV", async () => {
    const csv = `game_id,date,home_team_id,away_team_id,home_score,away_score,season
g1,2025-01-15,team_a,team_b,110,105,2025`;
    const games = await adapter.parseGames(csv);
    expect(games).toHaveLength(1);
    expect(games[0].externalId).toBe("g1");
    expect(games[0].homeTeamId).toBe("team_a");
    expect(games[0].homeScore).toBe(110);
    expect(games[0].date).toBeInstanceOf(Date);
  });

  it("should parse plays CSV", async () => {
    const csv = `play_id,game_id,period,time_remaining,event_type,player_id,team_id,points,assist_id,description,home_score,away_score
p1,g1,1,10:30,made_shot,player1,team_a,2,player2,Layup,2,0`;
    const plays = await adapter.parsePlays(csv);
    expect(plays).toHaveLength(1);
    expect(plays[0].externalId).toBe("p1");
    expect(plays[0].points).toBe(2);
    expect(plays[0].assistId).toBe("player2");
  });

  it("should parse shots CSV", async () => {
    const csv = `shot_id,game_id,player_id,team_id,period,time_remaining,x,y,made,shot_distance,shot_type,shot_zone,defender_id
s1,g1,player1,team_a,1,10:30,-22,15,true,2.7,2PT,Restricted Area,player6`;
    const shots = await adapter.parseShots(csv);
    expect(shots).toHaveLength(1);
    expect(shots[0].x).toBe(-22);
    expect(shots[0].y).toBe(15);
    expect(shots[0].made).toBe(true);
    expect(shots[0].defenderId).toBe("player6");
  });
});

describe("SampleJsonAdapter", () => {
  const adapter = new SampleJsonAdapter();

  it("should parse games JSON", async () => {
    const json = JSON.stringify([
      { game_id: "g1", date: "2025-01-15", home_team_id: "team_a", away_team_id: "team_b", home_score: 110, away_score: 105, season: "2025" },
    ]);
    const games = await adapter.parseGames(json);
    expect(games).toHaveLength(1);
    expect(games[0].externalId).toBe("g1");
  });

  it("should parse shots JSON with boolean made field", async () => {
    const json = JSON.stringify([
      { shot_id: "s1", game_id: "g1", player_id: "p1", period: 1, time_remaining: "10:00", x: 100, y: 200, made: true, shot_type: "3PT" },
    ]);
    const shots = await adapter.parseShots(json);
    expect(shots[0].made).toBe(true);
    expect(shots[0].shotType).toBe("3PT");
  });
});
