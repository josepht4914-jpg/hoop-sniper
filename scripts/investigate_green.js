// Investigation script for Javonte Green defender-selection bug
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

let raw = fs.readFileSync(path.join(__dirname, '..', 'deploy', '.azure-state.json'), 'utf8');
if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
const cfg = JSON.parse(raw);

(async () => {
  const client = new Client({ connectionString: cfg.databaseUrl, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    // 1. Find players
    const players = await client.query(`
      SELECT p.id, p.first_name AS "firstName", p.last_name AS "lastName", p.position,
             p.team_id AS "teamId", t.abbreviation
      FROM players p
      LEFT JOIN teams t ON t.id = p.team_id
      WHERE (p.first_name = 'Donovan' AND p.last_name = 'Mitchell')
         OR (p.first_name = 'Tobias' AND p.last_name = 'Harris')
         OR (p.first_name = 'Javonte' AND p.last_name = 'Green')
         OR (p.first_name = 'Jarrett' AND p.last_name = 'Allen')
         OR (p.first_name = 'Evan' AND p.last_name = 'Mobley')
         OR (p.first_name = 'Darius' AND p.last_name = 'Garland')
         OR (p.first_name = 'Isaiah' AND p.last_name = 'Stewart')
         OR (p.first_name = 'Jaden' AND p.last_name = 'Ivey')
         OR (p.first_name = 'Cade' AND p.last_name = 'Cunningham')
         OR (p.first_name = 'Max' AND p.last_name = 'Strus')
         OR (p.first_name = 'Ausar' AND p.last_name = 'Thompson')
         OR (p.first_name = 'Jalen' AND p.last_name = 'Duren')
      ORDER BY p.last_name
    `);
    console.log('--- PLAYERS ---');
    for (const r of players.rows) {
      console.log(`${r.firstName} ${r.lastName} | id=${r.id} | pos=${r.position} | team=${r.abbreviation || '?'} (${r.teamId})`);
    }

    const byName = {};
    for (const r of players.rows) byName[`${r.firstName} ${r.lastName}`] = r;

    const mitchell = byName['Donovan Mitchell'];
    const harris = byName['Tobias Harris'];
    const green = byName['Javonte Green'];

    if (!mitchell || !harris || !green) {
      console.log('Missing critical:', { mitchell: !!mitchell, harris: !!harris, green: !!green });
      return;
    }

    console.log(`\nGreen team: ${green.abbreviation} (${green.teamId})`);
    console.log(`Mitchell team: ${mitchell.abbreviation} (${mitchell.teamId})`);
    console.log(`Harris team: ${harris.abbreviation} (${harris.teamId})`);

    // 2. DefenderShooterEffect rows for Mitchell, candidates on Green's team
    console.log('\n--- DefenderShooterEffect: shooter=Mitchell, defenders on Green team (' + green.abbreviation + ') ---');
    const dseM = await client.query(`
      SELECT dse.defender_id AS "defenderId",
             dse.samples,
             dse.partial_possessions AS "partialPossessions",
             dse.shrunk_pts_delta AS "shrunkPtsDelta",
             dse.shrunk_threes_delta AS "shrunkThreesDelta",
             dse.shrunk_ast_delta AS "shrunkAstDelta",
             p.first_name AS "firstName", p.last_name AS "lastName", p.position
      FROM defender_shooter_effects dse
      JOIN players p ON p.id = dse.defender_id
      WHERE dse.shooter_id = $1 AND p.team_id = $2
      ORDER BY dse.samples DESC
    `, [mitchell.id, green.teamId]);
    for (const r of dseM.rows) {
      console.log(`  ${r.firstName} ${r.lastName} (${r.position}) | samples=${Number(r.samples).toFixed(2)} | pp=${Number(r.partialPossessions).toFixed(2)} | ptsDelta=${Number(r.shrunkPtsDelta).toFixed(3)}`);
    }

    console.log('\n--- DefenderShooterEffect: shooter=Harris, defenders on Green team (' + green.abbreviation + ') ---');
    const dseH = await client.query(`
      SELECT dse.defender_id AS "defenderId",
             dse.samples,
             dse.partial_possessions AS "partialPossessions",
             dse.shrunk_pts_delta AS "shrunkPtsDelta",
             dse.shrunk_threes_delta AS "shrunkThreesDelta",
             dse.shrunk_ast_delta AS "shrunkAstDelta",
             p.first_name AS "firstName", p.last_name AS "lastName", p.position
      FROM defender_shooter_effects dse
      JOIN players p ON p.id = dse.defender_id
      WHERE dse.shooter_id = $1 AND p.team_id = $2
      ORDER BY dse.samples DESC
    `, [harris.id, green.teamId]);
    for (const r of dseH.rows) {
      console.log(`  ${r.firstName} ${r.lastName} (${r.position}) | samples=${Number(r.samples).toFixed(2)} | pp=${Number(r.partialPossessions).toFixed(2)} | ptsDelta=${Number(r.shrunkPtsDelta).toFixed(3)}`);
    }

    // 3. Raw matchups Green vs Mitchell, Green vs Harris
    console.log('\n--- PlayerDefenderMatchup: defender=Green vs shooter=Mitchell (recent 30) ---');
    const pdmM = await client.query(`
      SELECT pdm.game_id AS "gameId",
             pdm.partial_possessions AS "partialPossessions",
             pdm.points,
             pdm.threes_made AS "threesMade",
             pdm.assists,
             pdm.matchup_minutes AS "matchupMinutes",
             g.date
      FROM player_defender_matchups pdm
      LEFT JOIN games g ON g.id = pdm.game_id
      WHERE pdm.defender_id = $1 AND pdm.shooter_id = $2
      ORDER BY g.date DESC NULLS LAST
      LIMIT 30
    `, [green.id, mitchell.id]);
    console.log(`  rows: ${pdmM.rows.length}`);
    for (const r of pdmM.rows) {
      console.log(`  date=${r.date?.toISOString?.()?.slice(0,10)} pp=${Number(r.partialPossessions).toFixed(2)} mm=${Number(r.matchupMinutes).toFixed(1)} pts=${r.points}`);
    }

    console.log('\n--- PlayerDefenderMatchup: defender=Green vs shooter=Harris (recent 30) ---');
    const pdmH = await client.query(`
      SELECT pdm.game_id AS "gameId",
             pdm.partial_possessions AS "partialPossessions",
             pdm.points,
             pdm.threes_made AS "threesMade",
             pdm.assists,
             pdm.matchup_minutes AS "matchupMinutes",
             g.date
      FROM player_defender_matchups pdm
      LEFT JOIN games g ON g.id = pdm.game_id
      WHERE pdm.defender_id = $1 AND pdm.shooter_id = $2
      ORDER BY g.date DESC NULLS LAST
      LIMIT 30
    `, [green.id, harris.id]);
    console.log(`  rows: ${pdmH.rows.length}`);
    for (const r of pdmH.rows) {
      console.log(`  date=${r.date?.toISOString?.()?.slice(0,10)} pp=${Number(r.partialPossessions).toFixed(2)} mm=${Number(r.matchupMinutes).toFixed(1)} pts=${r.points}`);
    }

    // 4. Green's recent 10-game minutes
    console.log('\n--- Javonte Green: last 10 game logs (minutes) ---');
    const logs = await client.query(`
      SELECT pgl.minutes, pgl.points, pgl.rebounds, pgl.assists, g.date
      FROM player_game_logs pgl
      JOIN games g ON g.id = pgl.game_id
      WHERE pgl.player_id = $1
      ORDER BY g.date DESC
      LIMIT 10
    `, [green.id]);
    let mpgSum = 0;
    for (const r of logs.rows) {
      console.log(`  date=${r.date?.toISOString?.()?.slice(0,10)} min=${Number(r.minutes).toFixed(1)} pts=${r.points}`);
      mpgSum += Number(r.minutes);
    }
    if (logs.rows.length > 0) {
      console.log(`  AVG MPG (last ${logs.rows.length}): ${(mpgSum / logs.rows.length).toFixed(2)}`);
    }

    // 5. positionsCompatible check (replicate the function)
    function positionsCompatible(s, d) {
      if (!s || !d) return true;
      const sIsPureG = s === 'G' || s === 'PG' || s === 'SG';
      const sIsPureC = s === 'C';
      if (sIsPureG) return /[GF]/.test(d);
      if (sIsPureC) return /[CF]/.test(d);
      return true;
    }
    console.log(`\n--- Position compatibility check ---`);
    console.log(`Mitchell pos=${mitchell.position}, Green pos=${green.position} → compat=${positionsCompatible(mitchell.position, green.position)}`);
    console.log(`Harris pos=${harris.position}, Green pos=${green.position} → compat=${positionsCompatible(harris.position, green.position)}`);

    // 6. Simulate the algorithm: who would be picked as primary defender for each shooter?
    // PAIR_MIN_SAMPLES=15, PAIR_STRONG_SAMPLES=60, BLEND_RATIO=1.7
    function simulate(label, dseRows) {
      console.log(`\n--- ALGORITHM SIMULATION: ${label} ---`);
      // Algorithm: orderBy samples DESC, filter OUT (we have no inj data — assume nobody out for sanity check), take top, if samples < 15 fallback, else pair-level
      // This script doesn't know tonight's outs — assume nobody out.
      const eligible = [...dseRows].sort((a,b) => Number(b.samples) - Number(a.samples));
      if (eligible.length === 0) {
        console.log(`  no candidates → position-fallback`);
        return;
      }
      const top = eligible[0];
      console.log(`  TOP by samples: ${top.firstName} ${top.lastName} (${top.position}) samples=${Number(top.samples).toFixed(2)} ptsDelta=${Number(top.shrunkPtsDelta).toFixed(3)}`);
      if (Number(top.samples) < 15) {
        console.log(`  samples ${Number(top.samples).toFixed(2)} < 15 → POSITION FALLBACK`);
        return;
      }
      const second = eligible[1];
      if (second && Number(second.samples) >= 15 && Number(top.samples) / Number(second.samples) <= 1.7) {
        console.log(`  BLEND: top + ${second.firstName} ${second.lastName} (samples=${Number(second.samples).toFixed(2)})`);
      } else if (Number(top.samples) >= 60) {
        console.log(`  STRONG pair-level → PRIMARY = ${top.firstName} ${top.lastName}`);
      } else {
        console.log(`  Mid-strength pair-level → PRIMARY = ${top.firstName} ${top.lastName}`);
      }
    }
    simulate('Mitchell shooter (CLE) vs DET defenders', dseM.rows);
    simulate('Harris shooter (DET) vs CLE defenders', dseH.rows);

  } finally {
    await client.end();
  }
})().catch(err => {
  console.error('FATAL:', err.message);
  console.error(err.stack);
  process.exit(1);
});
