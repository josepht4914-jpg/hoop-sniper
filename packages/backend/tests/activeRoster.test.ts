import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import prisma from "../src/db";
import { buildServer } from "../src/server";
import type { DatabaseAvailability } from "../src/services/observability/databaseAvailability";
import { NBA_TEAM_IDS } from "../src/services/ingest/nbaStats";
import { ingestNbaRosters } from "../src/services/ingest/nbaRosters";
import { activePlayers, rosterSnapshot, restoreRoster, currentExclusion } from "../src/services/ingest/activeRoster";
import { nbaRoster, uniqueNames, teamTable, singleEspnExtra } from "../src/services/ingest/rosterFeeds";

const now = Date.parse("2027-01-01T18:00:00Z");
const codes = "ATL BOS CLE NOP CHI DAL DEN GSW HOU LAC LAL MIA MIL MIN BKN NYK ORL IND PHI PHX POR SAC SAS OKC UTA MEM WAS DET TOR CHA".split(" ");
const teams = [...NBA_TEAM_IDS].map((id, i) => ({
  id: "t" + i, externalId: "nba_" + id, name: "Team " + i, abbreviation: codes[i],
}));
const make = (i: number, n: number) => ({
  id: "p" + n, externalId: "nba_player_" + n, firstName: "René", lastName: "P" + n,
  position: "C", jersey: n % 100, teamId: teams[i].id,
});
const roster = teams.map((_, i) => Array.from({ length: 14 }, (_, j) => make(i, 1000 + i * 100 + j)));
const feed = (i: number, players = roster[i]) => ({ resultSets: [{
  name: "CommonTeamRoster", headers: ["TeamID", "SEASON", "PLAYER_ID", "PLAYER", "POSITION", "NUM"],
  rowSet: players.map(p => [teams[i].externalId.slice(4), "2026", p.externalId.slice(11),
    p.firstName + " " + p.lastName, p.position, p.jersey]),
}] });

afterEach(() => { jest.restoreAllMocks(); });

function table(rows: typeof roster[number]) {
  return '<table><thead><tr><th>Player</th><th>#</th><th>Pos</th><th>Height</th></tr></thead><tbody>' +
    rows.map(p => '<tr><td><a href="/player/' + p.externalId.slice(11) + '/player-name">' +
      p.firstName + ' ' + p.lastName + '</a></td><td>' + p.jersey +
      '</td><td>C</td><td>6-9</td><td>235 lbs</td><td>JAN 1</td></tr>').join('') + '</tbody></table>';
}

test("official player links recover traded IDs, rejecting wrong clubs, duplicate IDs and changed layouts", () => {
  const rows = [...roster[0], roster[1][0]];
  const names = rows.map(p => ({ displayName: "Rene " + p.lastName }));
  expect(teamTable(table(rows), names)?.at(-1)).toMatchObject({ externalId: "nba_player_1100", jersey: 0 });
  expect(teamTable(table(roster[2]), names)).toBeNull();
  expect(teamTable(table(rows).replace("/1100/", "/1000/"), names)).toBeNull();
  expect(teamTable(table(rows).replace("Pos", "Age"), names)).toBeNull();
  expect(teamTable(table(rows).replace("/1100/", "/invalid/"), names)).toBeNull();
  expect(teamTable(table(rows.slice(0, 11)), names)).toBeNull();
  expect(teamTable(table(rows.slice(0, 13)), names)).toBeNull();
});

test("partial or swapped rosters cannot remove players and normalized name collisions are ambiguous", () => {
  expect(() => nbaRoster(feed(1), 1610612737, "2026-27")).toThrow();
  expect(() => nbaRoster(feed(0, roster[0].slice(0, 5)), 1610612737, "2026-27")).toThrow();
  expect(() => nbaRoster(feed(0), 1610612737, "2025-26")).toThrow();
  expect(() => nbaRoster(feed(0, [...roster[0], roster[0][0]]), 1610612737, "2026-27")).toThrow();
  expect(uniqueNames(["René", "Rene"], s => s).get("rene")).toBeNull();
});

test.each([16, 17, 18])("a %i-player club can reject a single stale ESPN listing only with complete agreement", size => {
  const players = Array.from({ length: size }, (_, i) => make(0, 100 + i));
  const espn = players.map(p => ({ displayName: "Rene " + p.lastName }));
  const stale = { displayName: "Waived Center" };
  const feed = [stale, ...espn];
  const official = teamTable(table(players), feed);
  expect(official).toHaveLength(size);
  expect(singleEspnExtra(official!, feed)).toBe(stale);
  expect(teamTable(table(players), [...feed, { displayName: "Another Center" }])).toBeNull();
  expect(teamTable(table(players.slice(0, 13)), feed)).toBeNull();
  expect(teamTable(table(players), [espn[0], ...espn])).toBeNull();
  expect(teamTable(table(players), [stale, { displayName: "Wrong Name" }, ...espn.slice(1)])).toBeNull();
  expect(currentExclusion({ teamId: "a", espnId: "17", confirmed: now }, "b", now + 1)).toBe(false);
});

test("verified rosters retain zero-minute players, cache searches, update deltas and survive failed feeds", async () => {
  const dir = await mkdtemp(join(tmpdir(), "roster-"));
  const file = join(dir, "roster.json");
  const clock = jest.spyOn(Date, "now").mockReturnValue(now);
  const teamRead = jest.spyOn(prisma.team, "findMany").mockResolvedValue(teams as never);
  const read = jest.spyOn(prisma.player, "findMany").mockResolvedValue([...roster.flat(), make(0, 9999)] as never);
  const write = jest.spyOn(prisma.player, "upsert").mockImplementation(({ create }) =>
    Promise.resolve({ id: "p" + create.externalId.slice(11), externalId: create.externalId }) as never);
  const tx = jest.spyOn(prisma, "$transaction").mockImplementation((async (writes: Promise<unknown>[]) =>
    Promise.all(writes)) as never);
  const count = jest.spyOn(prisma.player, "count").mockResolvedValue(0);
  const available = jest.fn(async () => false);
  const app = buildServer({ allowRead: available } as unknown as DatabaseAvailability);
  const active = roster.map(ps => ps.slice());
  let fail = false;
  let withTable = false;
  let nbaOnly = false;
  const extra: typeof active[number] = [];
  const request: typeof fetch = async url => {
    const path = new URL(String(url));
    if (path.hostname === "www.nba.com") {
      if (withTable && !fail && path.pathname === "/team/1610612738/celtics") return new Response(table(active[1]));
      throw new Error("Team page unavailable");
    }
    if (path.hostname === "stats.nba.com") {
      const i = teams.findIndex(t => t.externalId === "nba_" + path.searchParams.get("TeamID"));
      if ((i === 1 && !nbaOnly) || fail) throw new Error("NBA temporarily unavailable");
      return Response.json(feed(i, active[i]));
    }
    if (fail || nbaOnly) throw new Error("ESPN temporarily unavailable");
    const info = (i: number) => ({ id: String(i + 1), abbreviation: i === 3 ? "NO" : codes[i] });
    if (path.pathname.endsWith("/teams"))
      return Response.json({ sports: [{ leagues: [{ teams: teams.map((_, i) => ({ team: info(i) })) }] }] });
    const i = Number(path.pathname.split("/").at(-2)) - 1;
    return Response.json({ team: info(i), athletes: active[i].concat(i === 1 ? extra : []).map(p => ({
      id: "7" + p.id.slice(1), displayName: "Rene " + p.lastName,
    })) });
  };
  const sync = () => ingestNbaRosters({ season: "2026-27", file, fetchImpl: request });
  try {
    const first = await sync();
    expect(first.activePlayerIds).toHaveLength(420);
    expect(write).not.toHaveBeenCalled();
    expect(tx).not.toHaveBeenCalled();
    expect(activePlayers("t0").id?.in).toContain("p1000");
    expect(activePlayers("t0").id?.in).not.toContain("p9999");
    const search = (word: string) => app.inject("/api/players?search=" + word);
    expect((await search("9999")).json().pagination.total).toBe(0);
    expect((await search("rene%20P1301")).json().data[0]).toMatchObject({
      id: "p1301", espnId: "71301", team: { abbreviation: "NOP" },
    });
    for (let i = 0; i < 25; i++) {
      const response = (await app.inject("/api/players?limit=102&page=5")).json();
      expect(response.data).toHaveLength(12);
      expect(response.pagination).toMatchObject({ total: 420, totalPages: 5 });
    }
    expect(read).toHaveBeenCalledTimes(1);
    expect(teamRead).toHaveBeenCalledTimes(1);
    expect(count).not.toHaveBeenCalled();
    expect(available).not.toHaveBeenCalled();
    const traded = active[0].pop()!;
    // NBA Stats is unavailable for team 1. Carry the verified ESPN id
    // across the trade and leave a brand new, unlinked player unresolved.
    active[1].push(traded, make(1, 9998));
    active[3].shift();
    clock.mockReturnValue(now + 1000);
    const next = await sync();
    expect(new Set(next.changedCodes)).toEqual(new Set(["ATL", "BOS", "NOP"]));
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0][0].update.teamId).toBe("t1");
    expect(next.unmatchedByTeam).toEqual({ BOS: 1 });
    expect((await search("P9998")).json()).toMatchObject({ rosterUnmatched: 1, data: [] });
    expect(tx).toHaveBeenCalledTimes(1);
    expect((await search("P1300")).json().data).toEqual([]);
    expect(activePlayers("t1").id?.in).toContain(traded.id);
    const directory = (word: string) => app.inject("/api/players?directory=1&search=" + word);
    expect((await directory("P9998")).json()).toMatchObject({
      data: [{ id: "espn_79998", espnId: "79998", directoryOnly: true }], pagination: { total: 1 },
    });
    expect((await directory("")).json().pagination.total).toBe(420);
    expect(activePlayers("t1").id?.in).not.toContain("espn_79998");
    expect(read).toHaveBeenCalledTimes(2);
    // A separate team page can now resolve both a first-seen transfer
    // with no cached ESPN id and the new player. No duplicate card remains.
    active[1].push(make(0, 9999));
    withTable = true;
    await sync();
    expect((await directory("P9998")).json()).toMatchObject({
      rosterUnmatched: 0, data: [{ id: "p9998", externalId: "nba_player_9998" }], pagination: { total: 1 },
    });
    expect(activePlayers("t1").id?.in).toContain("p9999");
    expect(activePlayers("t0").id?.in).not.toContain("p9999");
    expect(rosterSnapshot()?.directory).toEqual([]);
    // A stale ESPN listing is already in the DB. NBA confirmation
    // removes it from both the directory and the forecast pool.
    const waived = make(1, 9988);
    extra.push(waived);
    const savedPlayers = active.flatMap((rows, i) => rows.map(p => ({ ...p, teamId: teams[i].id })));
    read.mockResolvedValue([...savedPlayers, waived] as never);
    await sync();
    const confirmed = Date.now();
    const exclusions = [{ teamId: "t1", espnId: "79988", confirmed }];
    expect((await restoreRoster(file))?.exclusions).toEqual(exclusions);
    const writeCount = write.mock.calls.length;
    withTable = false;
    // A successful NBA refresh during an ESPN outage must not discard
    // the waiver, or the stale listing can reappear on the next fallback.
    nbaOnly = true;
    clock.mockReturnValue(confirmed + 6 * 3600_000);
    await sync();
    expect(rosterSnapshot()?.exclusions).toEqual(exclusions);
    nbaOnly = false;
    extra.pop();
    clock.mockReturnValue(confirmed + 12 * 3600_000);
    await sync();
    expect(rosterSnapshot()?.exclusions).toEqual(exclusions);
    extra.push(waived);
    clock.mockReturnValue(confirmed + 24 * 3600_000);
    await sync();
    expect(rosterSnapshot()?.exclusions).toEqual(exclusions);
    expect((await directory("P9988")).json().data).toEqual([]);
    expect(activePlayers("t1").id?.in).not.toContain("p9988");
    // Reboot from an ESPN-only checkpoint. Its newer checked timestamp
    // must not extend the 36-hour age of the old NBA evidence.
    clock.mockReturnValue(confirmed + 36 * 3600_000);
    await restoreRoster(file);
    await sync();
    expect(rosterSnapshot()?.exclusions).toEqual([]);
    expect(activePlayers("t1").id?.in).toContain("p9988");
    withTable = true;
    await sync();
    expect(activePlayers("t1").id?.in).not.toContain("p9988");
    active[1].push(extra.pop()!);
    await sync();
    expect(rosterSnapshot()?.exclusions).toEqual([]);
    expect(activePlayers("t1").id?.in).toContain("p9988");
    const verified = rosterSnapshot();
    fail = true;
    await expect(sync()).rejects.toThrow("Missing team roster");
    expect(rosterSnapshot()).toBe(verified);
    expect(write).toHaveBeenCalledTimes(writeCount);
    expect(await restoreRoster(file)).toEqual(verified);
    clock.mockReturnValue(Date.now() + 37 * 3600_000);
    expect(rosterSnapshot()).toBeUndefined();
    expect((await search("9999")).statusCode).toBe(503);
    expect(read).toHaveBeenCalledTimes(10);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
