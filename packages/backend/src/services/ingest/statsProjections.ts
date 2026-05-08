// Stats-projection ingest from FantasyPros' daily projections feed.
//
// FantasyPros publishes per-day, per-player projected stat lines for
// the NBA slate (PTS/REB/AST/3PM/MIN). Their HTML page shows ALL
// rostered players for tonight's slate — including the small-market
// matchups that pundit articles ignore. This is exactly the
// full-slate signal the audit identified as missing.
//
// Why this lives in `ingest/` not `consensus/`: stat projections are
// a NUMERICAL forecast (e.g. "Tatum 28.4 points"), not a directional
// pick (over/under). The expert-consensus pipeline aggregates picks
// per (player, stat) into agree/disagree counts; mixing in
// numerical projections would force fake side/line values and
// contaminate the agreement math. Instead we persist projections
// to their own `stats_projections` table and consume them as a
// separate factor at projection time (services/analytics/...).
//
// Pipeline:
//   1. Fetch /nba/projections/daily-overall.php
//   2. Parse the <table id="experts"> rows → player + matchup + stats
//   3. Resolve each player to Player.id by canonical name
//   4. Resolve each (player, matchup) to Game.id by joining the
//      player's team + the opposing team listed in the row to
//      tonight's slate
//   5. Upsert StatsProjection rows for points / rebounds / assists /
//      threes, with projectedMinutes captured alongside

import type { PrismaClient } from "@prisma/client";

const SOURCE_LABEL = "fantasypros.com";
const FANTASYPROS_DAILY_URL =
  "https://www.fantasypros.com/nba/projections/daily-overall.php";

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

// Canonicalize names for matching against our Player table. Matches
// the canonName() helper in expertConsensus.ts — small enough to
// inline rather than import to avoid a service-tier circular dep.
function canonName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[.'"`-]/g, "")
    .trim()
    .toLowerCase();
}

// FantasyPros embeds the player's team and position in a small tag
// after the player name link. Extract the team abbreviation so we
// can resolve which game the row belongs to.
function extractTeam(rowHtml: string): string | null {
  // Looks like: <small>(DET - PG,SG)</small>
  const m = rowHtml.match(/<small>\(([A-Z]{2,4})\s*-/);
  return m ? m[1] : null;
}

// Pull the opponent team abbreviation out of the matchup cell.
// Format examples: "vs ORL", "@ ORL", "ORL". Strip the "vs"/"@"
// prefix and return the bare abbreviation.
function extractOpponent(rowHtml: string): string | null {
  // Find the second <td>: "<td ...>vs ORL</td>" or similar.
  const tdMatches = [...rowHtml.matchAll(/<td[^>]*>([^<]+)<\/td>/g)];
  if (tdMatches.length < 1) return null;
  // The matchup cell is typically the FIRST <td> after the player-label
  // (which is the first cell). So index 0 is the matchup since we're
  // already inside the row's content after the player cell.
  const cell = tdMatches[0][1].trim();
  const m = cell.match(/^(?:vs\s+|@\s+)?([A-Z]{2,4})$/);
  return m ? m[1] : null;
}

// Pull each <td class="center">VALUE</td> in column order. Returns
// the values as numbers; non-numeric cells become NaN.
function extractCenterCells(rowHtml: string): number[] {
  const cells = [...rowHtml.matchAll(/<td[^>]*class="center[^"]*"[^>]*>([^<]+)<\/td>/g)];
  return cells.map((m) => {
    const raw = m[1].trim();
    // FantasyPros formats percentages as ".461" — they're not stat
    // projections we care about (they're FG%/FT%) so they'd parse to
    // 0.461 which is fine; we just won't store them.
    const n = parseFloat(raw);
    return isNaN(n) ? NaN : n;
  });
}

export interface StatsProjectionIngestResult {
  rowsParsed: number;
  rowsResolvedPlayer: number;
  rowsResolvedGame: number;
  projectionsWritten: number; // 4 stats × resolved rows
  // Names parsed from the upstream feed that we couldn't resolve to a
  // Player row. These rows are NOT persisted (see upsert block) — kept
  // here as telemetry so a sudden spike (e.g. NBA mid-season trade
  // that broke our externalId resolver) is visible to operators.
  unmatched: string[];
  errors: string[];
}

export async function ingestStatsProjections(
  prisma: PrismaClient,
): Promise<StatsProjectionIngestResult> {
  const result: StatsProjectionIngestResult = {
    rowsParsed: 0,
    rowsResolvedPlayer: 0,
    rowsResolvedGame: 0,
    projectionsWritten: 0,
    unmatched: [],
    errors: [],
  };

  // 1. Fetch the FantasyPros daily projections page.
  let html: string;
  try {
    const res = await fetch(FANTASYPROS_DAILY_URL, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml",
      },
    });
    if (!res.ok) {
      result.errors.push(`fantasypros HTTP ${res.status}`);
      return result;
    }
    html = await res.text();
  } catch (e) {
    result.errors.push(`fantasypros fetch: ${(e as Error).message}`);
    return result;
  }

  // 2. Pull each <tr> row containing a fp-player-link. The structure
  //    is one <tr> per player with the layout:
  //    <td class="player-label">link + (TEAM - POS)</td>
  //    <td>vs OPPONENT</td>
  //    <td class="center">PTS</td>
  //    <td class="center">REB</td>
  //    <td class="center">AST</td>
  //    <td class="center">BLK</td>
  //    <td class="center">STL</td>
  //    <td class="center">FG%</td>
  //    <td class="center">FT%</td>
  //    <td class="center">3PM</td>
  //    <td class="center">GP</td>
  //    <td class="center">MIN</td>
  //    <td class="center">TO</td>
  const rowMatches = [
    ...html.matchAll(/<tr[^>]*class="mpb-player-\d+"[^>]*>([\s\S]*?)<\/tr>/g),
  ];
  if (rowMatches.length === 0) {
    // Fallback: looser pattern in case the wrapper class changes.
    const looseRows = [
      ...html.matchAll(/<tr[^>]*>([\s\S]*?fp-player-link[\s\S]*?)<\/tr>/g),
    ];
    if (looseRows.length === 0) {
      result.errors.push("fantasypros: no player rows parsed (selector regression?)");
      return result;
    }
    rowMatches.push(...looseRows);
  }

  // 3. Build a roster lookup ONCE up front. Pull every player in the
  //    league — the daily page may include any roster player.
  const players = await prisma.player.findMany({
    select: { id: true, firstName: true, lastName: true, teamId: true },
  });
  const playerByCanon = new Map<string, { id: string; teamId: string | null }>();
  for (const p of players) {
    const full = canonName(`${p.firstName} ${p.lastName}`);
    if (!playerByCanon.has(full)) {
      playerByCanon.set(full, { id: p.id, teamId: p.teamId });
    }
  }

  // 4. Build a game lookup keyed by (homeTeamAbbrev, awayTeamAbbrev)
  //    for tonight's CT slate so we can match player-team + opponent
  //    to a Game row. Use a wider window (yesterday → +30h) to match
  //    upcoming.ts's logic.
  const now = new Date();
  const wideWindowStart = new Date(now.getTime() - 6 * 60 * 60 * 1000);
  const wideWindowEnd = new Date(now.getTime() + 30 * 60 * 60 * 1000);
  const games = await prisma.game.findMany({
    where: {
      date: { gte: wideWindowStart, lte: wideWindowEnd },
      homeScore: null,
    },
    include: {
      homeTeam: { select: { abbreviation: true } },
      awayTeam: { select: { abbreviation: true } },
    },
  });
  const gameByPair = new Map<string, string>(); // "ABBR1::ABBR2" → gameId
  const teamToOpponent = new Map<string, string>(); // teamAbbr → opponentAbbr (single mapping per slate)
  for (const g of games) {
    const a = g.awayTeam.abbreviation;
    const h = g.homeTeam.abbreviation;
    gameByPair.set(`${a}::${h}`, g.id);
    gameByPair.set(`${h}::${a}`, g.id); // accept either orientation
    teamToOpponent.set(a, h);
    teamToOpponent.set(h, a);
  }

  // 5. Walk each parsed row and upsert StatsProjection entries.
  for (const rowMatch of rowMatches) {
    const rowHtml = rowMatch[1];
    result.rowsParsed++;

    // Player name from the fp-player-name attribute on the link.
    const nameMatch = rowHtml.match(/fp-player-name="([^"]+)"/);
    if (!nameMatch) continue;
    const playerNameRaw = nameMatch[1];
    const team = extractTeam(rowHtml);
    const opponent = extractOpponent(rowHtml);

    // Resolve player.
    const player = playerByCanon.get(canonName(playerNameRaw));
    if (player) result.rowsResolvedPlayer++;

    // Resolve game by (team, opponent) pair.
    let gameId: string | null = null;
    if (team && opponent) {
      gameId = gameByPair.get(`${team}::${opponent}`) ?? null;
    } else if (team) {
      // Fallback: just look up by team. Today only one game per team,
      // so this is unambiguous.
      const opp = teamToOpponent.get(team);
      if (opp) gameId = gameByPair.get(`${team}::${opp}`) ?? null;
    }
    if (gameId) result.rowsResolvedGame++;

    // Skip if we couldn't resolve to a game — without that we can't
    // attach the projection anywhere meaningful.
    if (!gameId) continue;

    // Parse the stat columns.
    const center = extractCenterCells(rowHtml);
    // Indexes: 0=PTS, 1=REB, 2=AST, 3=BLK, 4=STL, 5=FG%, 6=FT%, 7=3PM, 8=GP, 9=MIN, 10=TO
    const pts = center[0];
    const reb = center[1];
    const ast = center[2];
    const threes = center[7];
    const min = center[9];

    const upserts: Array<{ stat: string; value: number }> = [];
    if (Number.isFinite(pts)) upserts.push({ stat: "points", value: pts });
    if (Number.isFinite(reb)) upserts.push({ stat: "rebounds", value: reb });
    if (Number.isFinite(ast)) upserts.push({ stat: "assists", value: ast });
    if (Number.isFinite(threes)) upserts.push({ stat: "threes", value: threes });
    // Synthesize a PRA projection from the components — the model
    // projects PRA too, so capturing this as a discrete row makes the
    // factor wiring symmetric.
    if (Number.isFinite(pts) && Number.isFinite(reb) && Number.isFinite(ast)) {
      upserts.push({ stat: "pra", value: pts + reb + ast });
    }

    // Fix (May 2026 review): the upsert WHERE uses `playerId: player?.id
    // ?? ""` (empty string), but CREATE writes `playerId: null`. Postgres
    // treats "" as a literal value distinct from NULL, AND a unique
    // index over `(gameId, "", stat, source)` only collides with itself
    // — meanwhile every CREATE writes NULL which never collides with
    // anything. Result: every tick wrote a fresh duplicate row for any
    // unmatched player. Skip persistence entirely when we can't resolve
    // the player; we have nothing actionable to grade an unmatched
    // projection against anyway, and the row would just inflate the
    // table without ever being queried.
    if (!player?.id) {
      result.unmatched.push(playerNameRaw);
      continue;
    }
    for (const u of upserts) {
      try {
        await prisma.statsProjection.upsert({
          where: {
            uniq_stats_projection: {
              gameId,
              playerId: player.id,
              stat: u.stat,
              source: SOURCE_LABEL,
            },
          },
          update: {
            playerNameRaw: playerNameRaw.slice(0, 120),
            projectedValue: u.value,
            projectedMinutes: Number.isFinite(min) ? min : null,
            fetchedAt: new Date(),
          },
          create: {
            gameId,
            playerId: player.id,
            playerNameRaw: playerNameRaw.slice(0, 120),
            stat: u.stat,
            source: SOURCE_LABEL,
            projectedValue: u.value,
            projectedMinutes: Number.isFinite(min) ? min : null,
          },
        });
        result.projectionsWritten++;
      } catch (e) {
        result.errors.push(
          `upsert ${playerNameRaw} ${u.stat}: ${(e as Error).message}`,
        );
      }
    }
  }

  return result;
}
