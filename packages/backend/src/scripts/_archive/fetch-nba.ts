/**
 * Fetch real NBA data from stats.nba.com and load into the database.
 *
 * Usage:
 *   npx tsx src/scripts/fetch-nba.ts --season 2024-25
 *   npx tsx src/scripts/fetch-nba.ts --season 2024-25 --team LAL
 *   npx tsx src/scripts/fetch-nba.ts --season 2024-25 --games 50
 */

import prisma from "../db";

// --- Config ---
const args = process.argv.slice(2);
function getArg(name: string, fallback: string): string {
  const idx = args.indexOf(`--${name}`);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
}

const SEASON = getArg("season", "2024-25");
const TEAM_FILTER = getArg("team", "");
const MAX_GAMES = parseInt(getArg("games", "0"), 10);
const DELAY_MS = 1000;

const HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Accept-Encoding": "gzip, deflate, br",
  Connection: "keep-alive",
  Host: "stats.nba.com",
  Origin: "https://www.nba.com",
  Referer: "https://www.nba.com/",
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "same-site",
  "x-nba-stats-origin": "stats",
  "x-nba-stats-token": "true",
};

// --- Helpers ---

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface NbaApiResponse {
  resultSets: Array<{
    name: string;
    headers: string[];
    rowSet: Array<Array<string | number | null>>;
  }>;
}

async function nbaFetch(url: string, label: string): Promise<NbaApiResponse> {
  console.log(`  Fetching: ${label}...`);

  const res = await fetch(url, { headers: HEADERS });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    console.error(`  ERROR ${res.status} for ${label}: ${text.substring(0, 300)}`);
    throw new Error(`NBA API ${res.status}: ${label}`);
  }

  const data = (await res.json()) as NbaApiResponse;

  // Debug: show what we got
  if (data.resultSets && data.resultSets.length > 0) {
    console.log(`    Got ${data.resultSets[0].rowSet.length} rows (headers: ${data.resultSets[0].headers.slice(0, 5).join(", ")}...)`);
  } else {
    console.log(`    WARNING: No resultSets in response`);
    console.log(`    Response keys: ${Object.keys(data).join(", ")}`);
  }

  await sleep(DELAY_MS);
  return data;
}

function rowToObj(headers: string[], row: Array<string | number | null>): Record<string, string | number | null> {
  const obj: Record<string, string | number | null> = {};
  for (let i = 0; i < headers.length; i++) {
    obj[headers[i]] = row[i];
  }
  return obj;
}

// --- All 30 NBA teams hardcoded (avoids one flaky API call) ---
const NBA_TEAMS: Array<{ id: number; name: string; abbrev: string; conference: string }> = [
  { id: 1610612737, name: "Atlanta Hawks", abbrev: "ATL", conference: "East" },
  { id: 1610612738, name: "Boston Celtics", abbrev: "BOS", conference: "East" },
  { id: 1610612751, name: "Brooklyn Nets", abbrev: "BKN", conference: "East" },
  { id: 1610612766, name: "Charlotte Hornets", abbrev: "CHA", conference: "East" },
  { id: 1610612741, name: "Chicago Bulls", abbrev: "CHI", conference: "East" },
  { id: 1610612739, name: "Cleveland Cavaliers", abbrev: "CLE", conference: "East" },
  { id: 1610612742, name: "Dallas Mavericks", abbrev: "DAL", conference: "West" },
  { id: 1610612743, name: "Denver Nuggets", abbrev: "DEN", conference: "West" },
  { id: 1610612765, name: "Detroit Pistons", abbrev: "DET", conference: "East" },
  { id: 1610612744, name: "Golden State Warriors", abbrev: "GSW", conference: "West" },
  { id: 1610612745, name: "Houston Rockets", abbrev: "HOU", conference: "West" },
  { id: 1610612754, name: "Indiana Pacers", abbrev: "IND", conference: "East" },
  { id: 1610612746, name: "LA Clippers", abbrev: "LAC", conference: "West" },
  { id: 1610612747, name: "Los Angeles Lakers", abbrev: "LAL", conference: "West" },
  { id: 1610612763, name: "Memphis Grizzlies", abbrev: "MEM", conference: "West" },
  { id: 1610612748, name: "Miami Heat", abbrev: "MIA", conference: "East" },
  { id: 1610612749, name: "Milwaukee Bucks", abbrev: "MIL", conference: "East" },
  { id: 1610612750, name: "Minnesota Timberwolves", abbrev: "MIN", conference: "West" },
  { id: 1610612740, name: "New Orleans Pelicans", abbrev: "NOP", conference: "West" },
  { id: 1610612752, name: "New York Knicks", abbrev: "NYK", conference: "East" },
  { id: 1610612760, name: "Oklahoma City Thunder", abbrev: "OKC", conference: "West" },
  { id: 1610612753, name: "Orlando Magic", abbrev: "ORL", conference: "East" },
  { id: 1610612755, name: "Philadelphia 76ers", abbrev: "PHI", conference: "East" },
  { id: 1610612756, name: "Phoenix Suns", abbrev: "PHX", conference: "West" },
  { id: 1610612757, name: "Portland Trail Blazers", abbrev: "POR", conference: "West" },
  { id: 1610612758, name: "Sacramento Kings", abbrev: "SAC", conference: "West" },
  { id: 1610612759, name: "San Antonio Spurs", abbrev: "SAS", conference: "West" },
  { id: 1610612761, name: "Toronto Raptors", abbrev: "TOR", conference: "East" },
  { id: 1610612762, name: "Utah Jazz", abbrev: "UTA", conference: "West" },
  { id: 1610612764, name: "Washington Wizards", abbrev: "WAS", conference: "East" },
];

// --- Step 1: Load teams ---
async function loadTeams(): Promise<Map<number, string>> {
  console.log("\n=== Loading Teams ===");

  const teamsToLoad = TEAM_FILTER
    ? NBA_TEAMS.filter((t) => t.abbrev === TEAM_FILTER)
    : NBA_TEAMS;

  const teamMap = new Map<number, string>();

  for (const t of teamsToLoad) {
    const team = await prisma.team.upsert({
      where: { externalId: `nba_${t.id}` },
      update: { name: t.name, abbreviation: t.abbrev, conference: t.conference },
      create: { externalId: `nba_${t.id}`, name: t.name, abbreviation: t.abbrev, conference: t.conference },
    });
    teamMap.set(t.id, team.id);
  }

  console.log(`  Loaded ${teamMap.size} teams`);
  return teamMap;
}

// --- Step 2: Fetch rosters ---
async function fetchPlayers(teamMap: Map<number, string>): Promise<Map<number, string>> {
  console.log("\n=== Fetching Players ===");

  const playerMap = new Map<number, string>();

  for (const [nbaTeamId, prismaTeamId] of teamMap) {
    const url = `https://stats.nba.com/stats/commonteamroster?Season=${SEASON}&TeamID=${nbaTeamId}`;
    const abbrev = NBA_TEAMS.find((t) => t.id === nbaTeamId)?.abbrev ?? String(nbaTeamId);

    try {
      const data = await nbaFetch(url, `roster ${abbrev}`);
      const rs = data.resultSets[0];

      for (const row of rs.rowSet) {
        const obj = rowToObj(rs.headers, row);
        const nbaPlayerId = Number(obj["PLAYER_ID"]);
        const fullName = String(obj["PLAYER"] ?? "");
        const parts = fullName.split(" ");
        const firstName = parts[0] ?? "";
        const lastName = parts.slice(1).join(" ") || "Unknown";
        const jersey = obj["NUM"] ? parseInt(String(obj["NUM"]), 10) : null;
        const position = obj["POSITION"] ? String(obj["POSITION"]).substring(0, 5) : null;

        const player = await prisma.player.upsert({
          where: { externalId: `nba_${nbaPlayerId}` },
          update: { firstName, lastName, teamId: prismaTeamId, position, jersey: isNaN(jersey ?? NaN) ? null : jersey },
          create: { externalId: `nba_${nbaPlayerId}`, firstName, lastName, teamId: prismaTeamId, position, jersey: isNaN(jersey ?? NaN) ? null : jersey },
        });
        playerMap.set(nbaPlayerId, player.id);
      }

      console.log(`    ${abbrev}: ${rs.rowSet.length} players`);
    } catch (err) {
      console.error(`    ERROR fetching roster for ${abbrev}:`, err instanceof Error ? err.message : err);
    }
  }

  console.log(`  Total: ${playerMap.size} players`);
  return playerMap;
}

// Helper: fetch roster for a set of team IDs and add to playerMap
async function fetchOpponentPlayers(
  oppNbaIds: Set<number>,
  teamMap: Map<number, string>,
  playerMap: Map<number, string>,
): Promise<void> {
  for (const nbaTeamId of oppNbaIds) {
    const prismaTeamId = teamMap.get(nbaTeamId);
    if (!prismaTeamId) continue;
    const abbrev = NBA_TEAMS.find((t) => t.id === nbaTeamId)?.abbrev ?? String(nbaTeamId);

    try {
      const url = `https://stats.nba.com/stats/commonteamroster?Season=${SEASON}&TeamID=${nbaTeamId}`;
      const data = await nbaFetch(url, `roster ${abbrev}`);
      const rs = data.resultSets[0];

      for (const row of rs.rowSet) {
        const obj = rowToObj(rs.headers, row);
        const nbaPlayerId = Number(obj["PLAYER_ID"]);
        if (playerMap.has(nbaPlayerId)) continue; // already loaded

        const fullName = String(obj["PLAYER"] ?? "");
        const parts = fullName.split(" ");
        const firstName = parts[0] ?? "";
        const lastName = parts.slice(1).join(" ") || "Unknown";
        const jersey = obj["NUM"] ? parseInt(String(obj["NUM"]), 10) : null;
        const position = obj["POSITION"] ? String(obj["POSITION"]).substring(0, 5) : null;

        const player = await prisma.player.upsert({
          where: { externalId: `nba_${nbaPlayerId}` },
          update: { firstName, lastName, teamId: prismaTeamId, position, jersey: isNaN(jersey ?? NaN) ? null : jersey },
          create: { externalId: `nba_${nbaPlayerId}`, firstName, lastName, teamId: prismaTeamId, position, jersey: isNaN(jersey ?? NaN) ? null : jersey },
        });
        playerMap.set(nbaPlayerId, player.id);
      }

      console.log(`    ${abbrev}: ${rs.rowSet.length} players`);
    } catch (err) {
      console.error(`    ERROR roster ${abbrev}:`, err instanceof Error ? err.message : err);
    }
  }
}

// --- Step 3: Fetch games ---
// When filtering by one team, leaguegamefinder only returns that team's rows.
// Each row has a MATCHUP like "LAL vs. BOS" (home) or "LAL @ BOS" (away).
// We parse the opponent abbreviation from the matchup string and look up
// the opponent's NBA team ID from our hardcoded list so we can create the
// game record with both home and away teams.
async function fetchGames(
  teamMap: Map<number, string>,
  playerMap: Map<number, string>,
): Promise<Array<{ nbaGameId: string; prismaId: string; homeTeamNbaId: number; awayTeamNbaId: number }>> {
  console.log("\n=== Fetching Games ===");

  // Build abbreviation → NBA ID lookup
  const abbrevToNbaId = new Map(NBA_TEAMS.map((t) => [t.abbrev, t.id]));

  interface GameInfo {
    homeNba: number;
    awayNba: number;
    date: string;
    homePts: number;
    awayPts: number;
  }

  const gameSet = new Map<string, GameInfo>();

  for (const [nbaTeamId] of teamMap) {
    const abbrev = NBA_TEAMS.find((t) => t.id === nbaTeamId)?.abbrev ?? String(nbaTeamId);
    const url = `https://stats.nba.com/stats/leaguegamefinder?LeagueID=00&Season=${SEASON}&SeasonType=Regular+Season&TeamID=${nbaTeamId}`;

    try {
      const data = await nbaFetch(url, `games ${abbrev}`);
      const rs = data.resultSets[0];

      for (const row of rs.rowSet) {
        const obj = rowToObj(rs.headers, row);
        const gameId = String(obj["GAME_ID"]);
        const matchup = String(obj["MATCHUP"] ?? ""); // e.g. "LAL vs. BOS" or "LAL @ BOS"
        const isHome = matchup.includes("vs.");
        const teamNbaId = Number(obj["TEAM_ID"]);
        const pts = Number(obj["PTS"] ?? 0);
        const dateStr = String(obj["GAME_DATE"]).substring(0, 10);

        // Parse opponent abbreviation from matchup string
        // "LAL vs. BOS" → "BOS", "LAL @ CHI" → "CHI"
        const oppAbbrev = matchup.replace(/.*(?:vs\.|@)\s*/, "").trim();
        const oppNbaId = abbrevToNbaId.get(oppAbbrev) ?? 0;

        if (!gameSet.has(gameId)) {
          gameSet.set(gameId, { homeNba: 0, awayNba: 0, date: dateStr, homePts: 0, awayPts: 0 });
        }
        const g = gameSet.get(gameId)!;
        if (isHome) {
          g.homeNba = teamNbaId;
          g.homePts = pts;
          g.awayNba = oppNbaId;
        } else {
          g.awayNba = teamNbaId;
          g.awayPts = pts;
          g.homeNba = oppNbaId;
        }
        g.date = dateStr;
      }

      console.log(`    ${abbrev}: ${rs.rowSet.length} game entries`);
    } catch (err) {
      console.error(`    ERROR fetching games for ${abbrev}:`, err instanceof Error ? err.message : err);
    }
  }

  // Ensure all opponent teams exist in DB (auto-create from hardcoded list)
  const opponentNbaIds = new Set<number>();
  for (const [, g] of gameSet) {
    if (g.homeNba && !teamMap.has(g.homeNba)) opponentNbaIds.add(g.homeNba);
    if (g.awayNba && !teamMap.has(g.awayNba)) opponentNbaIds.add(g.awayNba);
  }

  if (opponentNbaIds.size > 0) {
    console.log(`  Auto-creating ${opponentNbaIds.size} opponent teams and fetching their rosters...`);
    for (const oppId of opponentNbaIds) {
      const info = NBA_TEAMS.find((t) => t.id === oppId);
      if (!info) continue;
      const team = await prisma.team.upsert({
        where: { externalId: `nba_${oppId}` },
        update: { name: info.name, abbreviation: info.abbrev, conference: info.conference },
        create: { externalId: `nba_${oppId}`, name: info.name, abbreviation: info.abbrev, conference: info.conference },
      });
      teamMap.set(oppId, team.id);
    }

    // Fetch rosters for opponent teams so their players exist in playerMap
    console.log(`  Fetching rosters for opponent teams...`);
    await fetchOpponentPlayers(opponentNbaIds, teamMap, playerMap);
  }

  // Now filter — both teams should be in teamMap
  const validGames = [...gameSet.entries()].filter(
    ([, g]) => g.homeNba && g.awayNba && teamMap.has(g.homeNba) && teamMap.has(g.awayNba),
  );

  validGames.sort((a, b) => a[1].date.localeCompare(b[1].date));
  const gamesToLoad = MAX_GAMES > 0 ? validGames.slice(-MAX_GAMES) : validGames;

  console.log(`\n  Found ${validGames.length} valid games, loading ${gamesToLoad.length}`);

  const result: Array<{ nbaGameId: string; prismaId: string; homeTeamNbaId: number; awayTeamNbaId: number }> = [];

  for (const [nbaGameId, g] of gamesToLoad) {
    const game = await prisma.game.upsert({
      where: { externalId: `nba_${nbaGameId}` },
      update: {
        date: new Date(g.date),
        homeTeamId: teamMap.get(g.homeNba)!,
        awayTeamId: teamMap.get(g.awayNba)!,
        homeScore: g.homePts,
        awayScore: g.awayPts,
        season: SEASON,
      },
      create: {
        externalId: `nba_${nbaGameId}`,
        date: new Date(g.date),
        homeTeamId: teamMap.get(g.homeNba)!,
        awayTeamId: teamMap.get(g.awayNba)!,
        homeScore: g.homePts,
        awayScore: g.awayPts,
        season: SEASON,
      },
    });
    result.push({ nbaGameId, prismaId: game.id, homeTeamNbaId: g.homeNba, awayTeamNbaId: g.awayNba });
  }

  console.log(`  Loaded ${result.length} games into DB`);
  return result;
}

// --- Step 4: Fetch shot charts per team ---
async function fetchShots(
  teamMap: Map<number, string>,
  playerMap: Map<number, string>,
  games: Array<{ nbaGameId: string; prismaId: string }>,
): Promise<void> {
  console.log("\n=== Fetching Shot Data ===");

  const gameIdMap = new Map(games.map((g) => [g.nbaGameId, g.prismaId]));
  let totalShots = 0;

  for (const [nbaTeamId, prismaTeamId] of teamMap) {
    const abbrev = NBA_TEAMS.find((t) => t.id === nbaTeamId)?.abbrev ?? String(nbaTeamId);

    try {
      const url = `https://stats.nba.com/stats/shotchartdetail?ContextMeasure=FGA&DateFrom=&DateTo=&GameID=&GameSegment=&LastNGames=0&LeagueID=00&Location=&Month=0&OpponentTeamID=0&Outcome=&Period=0&PlayerID=0&PlayerPosition=&RangeType=0&Season=${SEASON}&SeasonSegment=&SeasonType=Regular+Season&TeamID=${nbaTeamId}&VsConference=&VsDivision=&StartPeriod=1&EndPeriod=10&StartRange=0&EndRange=28800`;

      const data = await nbaFetch(url, `shots ${abbrev}`);
      const rs = data.resultSets[0];
      let teamShotCount = 0;

      const shotsToCreate: Array<{
        externalId: string;
        gameId: string;
        playerId: string;
        teamId: string;
        period: number;
        timeRemaining: string;
        x: number;
        y: number;
        made: boolean;
        shotDistance: number | null;
        shotType: string;
        shotZone: string | null;
      }> = [];

      for (const row of rs.rowSet) {
        const obj = rowToObj(rs.headers, row);
        const nbaGameId = String(obj["GAME_ID"]);
        const prismaGameId = gameIdMap.get(nbaGameId);
        if (!prismaGameId) continue;

        const nbaPlayerId = Number(obj["PLAYER_ID"]);
        const prismaPlayerId = playerMap.get(nbaPlayerId);
        if (!prismaPlayerId) continue;

        const period = Number(obj["PERIOD"] ?? 1);
        const minutesRemaining = Number(obj["MINUTES_REMAINING"] ?? 0);
        const secondsRemaining = Number(obj["SECONDS_REMAINING"] ?? 0);
        const timeRemaining = `${minutesRemaining}:${String(secondsRemaining).padStart(2, "0")}`;

        const x = Number(obj["LOC_X"] ?? 0);
        const y = Number(obj["LOC_Y"] ?? 0);
        const made = String(obj["SHOT_MADE_FLAG"]) === "1";
        const shotDist = obj["SHOT_DISTANCE"] != null ? Number(obj["SHOT_DISTANCE"]) : null;
        const shotType = String(obj["SHOT_TYPE"] ?? "").includes("3") ? "3PT" : "2PT";
        const shotZone = obj["SHOT_ZONE_BASIC"] ? String(obj["SHOT_ZONE_BASIC"]) : null;
        const eventId = String(obj["GAME_EVENT_ID"] ?? teamShotCount);

        shotsToCreate.push({
          externalId: `nba_${nbaGameId}_${eventId}`,
          gameId: prismaGameId,
          playerId: prismaPlayerId,
          teamId: prismaTeamId,
          period,
          timeRemaining,
          x,
          y,
          made,
          shotDistance: shotDist,
          shotType,
          shotZone,
        });

        teamShotCount++;
      }

      // Batch insert
      for (let i = 0; i < shotsToCreate.length; i += 500) {
        const batch = shotsToCreate.slice(i, i + 500);
        await prisma.shot.createMany({ data: batch, skipDuplicates: true });
      }

      totalShots += teamShotCount;
      console.log(`    ${abbrev}: ${teamShotCount} shots loaded`);
    } catch (err) {
      console.error(`    ERROR shots for ${abbrev}:`, err instanceof Error ? err.message : err);
    }
  }

  console.log(`  Total shots loaded: ${totalShots}`);
}

// --- Step 5: Fetch play-by-play ---
async function fetchPlayByPlay(
  games: Array<{ nbaGameId: string; prismaId: string }>,
  teamMap: Map<number, string>,
  playerMap: Map<number, string>,
): Promise<void> {
  console.log("\n=== Fetching Play-by-Play ===");
  console.log(`  ${games.length} games to process...`);

  let totalPlays = 0;

  for (let gi = 0; gi < games.length; gi++) {
    const game = games[gi];
    if ((gi + 1) % 10 === 0 || gi === 0) {
      console.log(`  Game ${gi + 1}/${games.length}...`);
    }

    try {
      const url = `https://stats.nba.com/stats/playbyplayv2?GameID=${game.nbaGameId}&StartPeriod=1&EndPeriod=10`;
      const data = await nbaFetch(url, `pbp game ${gi + 1}`);
      if (!data.resultSets || !data.resultSets[0]) {
        console.log(`    Skipping game ${game.nbaGameId}: no play-by-play data`);
        continue;
      }
      const rs = data.resultSets[0];

      const playsToCreate: Array<{
        externalId: string;
        gameId: string;
        period: number;
        timeRemaining: string;
        eventType: string;
        playerId: string | undefined;
        teamId: string | undefined;
        points: number;
        description: string | undefined;
        homeScore: number | undefined;
        awayScore: number | undefined;
      }> = [];

      for (const row of rs.rowSet) {
        const obj = rowToObj(rs.headers, row);
        const eventNum = Number(obj["EVENTNUM"] ?? 0);
        const period = Number(obj["PERIOD"] ?? 1);
        const clock = String(obj["PCTIMESTRING"] ?? "0:00");
        const eventMsgType = Number(obj["EVENTMSGTYPE"] ?? 0);

        let eventType = "other";
        let points = 0;
        if (eventMsgType === 1) {
          eventType = "made_shot";
          const desc = String(obj["HOMEDESCRIPTION"] ?? obj["VISITORDESCRIPTION"] ?? "");
          points = desc.includes("3PT") ? 3 : 2;
        } else if (eventMsgType === 2) eventType = "missed_shot";
        else if (eventMsgType === 3) {
          eventType = "free_throw";
          const desc = String(obj["HOMEDESCRIPTION"] ?? obj["VISITORDESCRIPTION"] ?? "");
          points = desc.includes("MISS") ? 0 : 1;
        } else if (eventMsgType === 4) eventType = "rebound";
        else if (eventMsgType === 5) eventType = "turnover";
        else if (eventMsgType === 6) eventType = "foul";
        else if (eventMsgType === 8) eventType = "substitution";
        else if (eventMsgType === 12) eventType = "period_start";
        else if (eventMsgType === 13) eventType = "period_end";

        const nbaPlayerId1 = obj["PLAYER1_ID"] ? Number(obj["PLAYER1_ID"]) : null;
        const nbaTeamId1 = obj["PLAYER1_TEAM_ID"] ? Number(obj["PLAYER1_TEAM_ID"]) : null;

        const prismaPlayerId = nbaPlayerId1 ? playerMap.get(nbaPlayerId1) : undefined;
        const prismaTeamId = nbaTeamId1 ? teamMap.get(nbaTeamId1) : undefined;

        const scoreStr = String(obj["SCORE"] ?? "");
        let homeScore: number | undefined;
        let awayScore: number | undefined;
        if (scoreStr.includes("-")) {
          const parts = scoreStr.split("-").map((s) => parseInt(s.trim(), 10));
          if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
            awayScore = parts[0];
            homeScore = parts[1];
          }
        }

        const description =
          String(obj["HOMEDESCRIPTION"] ?? "") ||
          String(obj["VISITORDESCRIPTION"] ?? "") ||
          String(obj["NEUTRALDESCRIPTION"] ?? "") ||
          undefined;

        playsToCreate.push({
          externalId: `nba_${game.nbaGameId}_${eventNum}`,
          gameId: game.prismaId,
          period,
          timeRemaining: clock,
          eventType,
          playerId: prismaPlayerId,
          teamId: prismaTeamId,
          points,
          description: description || undefined,
          homeScore,
          awayScore,
        });
      }

      for (let i = 0; i < playsToCreate.length; i += 500) {
        const batch = playsToCreate.slice(i, i + 500);
        await prisma.play.createMany({ data: batch, skipDuplicates: true });
      }

      totalPlays += playsToCreate.length;
    } catch (err) {
      console.error(`    ERROR pbp game ${game.nbaGameId}:`, err instanceof Error ? err.message : err);
    }
  }

  console.log(`  Total plays loaded: ${totalPlays}`);
}

// --- Main ---
async function main() {
  console.log(`\n========================================`);
  console.log(`  LFG NBA Data Fetcher`);
  console.log(`  Season: ${SEASON}`);
  console.log(`  Team filter: ${TEAM_FILTER || "(all 30 teams)"}`);
  console.log(`  Max games: ${MAX_GAMES || "(all)"}`);
  console.log(`========================================\n`);

  // Step 1: Teams (hardcoded, no API call needed)
  const teamMap = await loadTeams();

  // Step 2: Player rosters
  const playerMap = await fetchPlayers(teamMap);

  // Step 3: Games (also auto-creates opponent teams + fetches their rosters)
  const games = await fetchGames(teamMap, playerMap);

  // Step 4: Shots
  await fetchShots(teamMap, playerMap, games);

  // Step 5: Play-by-play (slowest — one API call per game)
  await fetchPlayByPlay(games, teamMap, playerMap);

  // Summary
  const [teamCount, playerCount, gameCount, shotCount, playCount] = await Promise.all([
    prisma.team.count(),
    prisma.player.count(),
    prisma.game.count(),
    prisma.shot.count(),
    prisma.play.count(),
  ]);

  console.log(`\n========================================`);
  console.log(`  DONE!`);
  console.log(`  Teams:   ${teamCount}`);
  console.log(`  Players: ${playerCount}`);
  console.log(`  Games:   ${gameCount}`);
  console.log(`  Shots:   ${shotCount}`);
  console.log(`  Plays:   ${playCount}`);
  console.log(`========================================\n`);
}

main()
  .catch((e) => {
    console.error("Fatal error:", e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
