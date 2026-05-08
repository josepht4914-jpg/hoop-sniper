// Investigation script - part 2: correct opposing-team queries + fallback simulation
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

let raw = fs.readFileSync(path.join(__dirname, '..', 'deploy', '.azure-state.json'), 'utf8');
if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
const cfg = JSON.parse(raw);

const MITCHELL = 'cmo46qahp002vl1hw521oqs0x'; // CLE, G
const HARRIS = 'cmo46rv9n00whl1hwm4pn4bc5';   // DET, F
const GREEN = 'cmo46rv9y00wvl1hwtbs5qm1c';    // DET, G
const CLE = 'cmnt4ovz000056jlgw207yja6';
const DET = 'cmnt4ovzj00086jlgatcs74ul';

(async () => {
  const c = new Client({ connectionString: cfg.databaseUrl, ssl: { rejectUnauthorized: false } });
  await c.connect();
  try {
    // Mitchell (CLE) shooter → defenders on DET (opposing)
    console.log('=== Mitchell (CLE shooter) vs DET defenders [DefenderShooterEffect] ===');
    const dseM = await c.query(`
      SELECT dse.defender_id AS "defenderId",
             dse.samples,
             dse.partial_possessions AS "partialPossessions",
             dse.shrunk_pts_delta AS "shrunkPtsDelta",
             p.first_name||' '||p.last_name AS name, p.position
      FROM defender_shooter_effects dse
      JOIN players p ON p.id = dse.defender_id
      WHERE dse.shooter_id = $1 AND p.team_id = $2
      ORDER BY dse.samples DESC
    `, [MITCHELL, DET]);
    console.log(`rows: ${dseM.rows.length}`);
    for (const r of dseM.rows) {
      console.log(`  ${r.name.padEnd(22)} (${(r.position||'?').padEnd(4)}) samples=${Number(r.samples).toFixed(2).padStart(7)} pp=${Number(r.partialPossessions).toFixed(2).padStart(7)} ptsDelta=${Number(r.shrunkPtsDelta).toFixed(3)}`);
    }

    // Harris (DET) shooter → defenders on CLE (opposing)
    console.log('\n=== Harris (DET shooter) vs CLE defenders [DefenderShooterEffect] ===');
    const dseH = await c.query(`
      SELECT dse.defender_id AS "defenderId",
             dse.samples,
             dse.partial_possessions AS "partialPossessions",
             dse.shrunk_pts_delta AS "shrunkPtsDelta",
             p.first_name||' '||p.last_name AS name, p.position
      FROM defender_shooter_effects dse
      JOIN players p ON p.id = dse.defender_id
      WHERE dse.shooter_id = $1 AND p.team_id = $2
      ORDER BY dse.samples DESC
    `, [HARRIS, CLE]);
    console.log(`rows: ${dseH.rows.length}`);
    for (const r of dseH.rows) {
      console.log(`  ${r.name.padEnd(22)} (${(r.position||'?').padEnd(4)}) samples=${Number(r.samples).toFixed(2).padStart(7)} pp=${Number(r.partialPossessions).toFixed(2).padStart(7)} ptsDelta=${Number(r.shrunkPtsDelta).toFixed(3)}`);
    }

    // ── Position fallback: aggregate DET defenders across ALL their shooter rows
    console.log('\n=== POSITION FALLBACK SIMULATION ===');
    console.log('--- DET defenders (would be picked for Mitchell, who is G) ---');
    const fallDET = await c.query(`
      SELECT dse.defender_id AS "defenderId",
             SUM(dse.samples) AS "totalSamples",
             SUM(dse.shrunk_pts_delta * dse.samples) / NULLIF(SUM(dse.samples),0) AS "avgWeightedPts",
             p.first_name||' '||p.last_name AS name, p.position
      FROM defender_shooter_effects dse
      JOIN players p ON p.id = dse.defender_id
      WHERE p.team_id = $1
        AND dse.samples >= 30
      GROUP BY dse.defender_id, p.first_name, p.last_name, p.position
      HAVING SUM(dse.samples) >= 100
      ORDER BY SUM(dse.shrunk_pts_delta * dse.samples) / NULLIF(SUM(dse.samples),0) ASC
    `, [DET]);
    function compat(s, d) {
      if (!s || !d) return true;
      if (s === 'G' || s === 'PG' || s === 'SG') return /[GF]/.test(d);
      if (s === 'C') return /[CF]/.test(d);
      return true;
    }
    let mitchellPick = null;
    for (const r of fallDET.rows) {
      const ok = compat('G', r.position);
      const flag = ok ? '✓' : '✗ filtered (position)';
      console.log(`  ${r.name.padEnd(22)} (${(r.position||'?').padEnd(4)}) totalSamples=${Number(r.totalSamples).toFixed(1).padStart(7)} avgPtsDelta=${Number(r.avgWeightedPts).toFixed(3)} ${flag}`);
      if (!mitchellPick && ok) mitchellPick = r;
    }
    console.log(`\n→ Mitchell primary defender (position-fallback): ${mitchellPick ? mitchellPick.name : 'NONE'}`);

    console.log('\n--- CLE defenders (would be picked for Harris, who is F) ---');
    const fallCLE = await c.query(`
      SELECT dse.defender_id AS "defenderId",
             SUM(dse.samples) AS "totalSamples",
             SUM(dse.shrunk_pts_delta * dse.samples) / NULLIF(SUM(dse.samples),0) AS "avgWeightedPts",
             p.first_name||' '||p.last_name AS name, p.position
      FROM defender_shooter_effects dse
      JOIN players p ON p.id = dse.defender_id
      WHERE p.team_id = $1
        AND dse.samples >= 30
      GROUP BY dse.defender_id, p.first_name, p.last_name, p.position
      HAVING SUM(dse.samples) >= 100
      ORDER BY SUM(dse.shrunk_pts_delta * dse.samples) / NULLIF(SUM(dse.samples),0) ASC
    `, [CLE]);
    let harrisPick = null;
    for (const r of fallCLE.rows) {
      const ok = compat('F', r.position);
      const flag = ok ? '✓' : '✗ filtered (position)';
      console.log(`  ${r.name.padEnd(22)} (${(r.position||'?').padEnd(4)}) totalSamples=${Number(r.totalSamples).toFixed(1).padStart(7)} avgPtsDelta=${Number(r.avgWeightedPts).toFixed(3)} ${flag}`);
      if (!harrisPick && ok) harrisPick = r;
    }
    console.log(`\n→ Harris primary defender (position-fallback): ${harrisPick ? harrisPick.name : 'NONE'}`);

    // Also check pair-level for CLE defenders against Mitchell's likely defenders for sanity
    console.log('\n=== Mitchell pair-level — full ranked list (DET candidates, samples DESC) ===');
    const allDseM = await c.query(`
      SELECT dse.samples, dse.partial_possessions AS pp,
             dse.shrunk_pts_delta AS pts,
             p.first_name||' '||p.last_name AS name, p.position
      FROM defender_shooter_effects dse
      JOIN players p ON p.id = dse.defender_id
      WHERE dse.shooter_id = $1 AND p.team_id = $2
      ORDER BY dse.samples DESC
    `, [MITCHELL, DET]);
    for (const r of allDseM.rows) {
      console.log(`  ${r.name.padEnd(22)} (${(r.position||'?').padEnd(4)}) samples=${Number(r.samples).toFixed(2).padStart(7)} pp=${Number(r.pp).toFixed(2).padStart(7)} ptsDelta=${Number(r.pts).toFixed(3)}`);
    }

    // 5. Pull Green's RAW PlayerDefenderMatchup against ALL CLE shooters (showing why he might rank)
    console.log('\n=== Green raw matchup history against ALL CLE shooters ===');
    const grnRaw = await c.query(`
      SELECT pdm.shooter_id, p.first_name||' '||p.last_name AS shooter_name,
             p.position AS shooter_pos,
             COUNT(*) AS games,
             SUM(pdm.partial_possessions) AS total_pp,
             SUM(pdm.matchup_minutes) AS total_mm,
             MAX(g.date) AS last_game
      FROM player_defender_matchups pdm
      JOIN players p ON p.id = pdm.shooter_id
      JOIN games g ON g.id = pdm.game_id
      WHERE pdm.defender_id = $1 AND p.team_id = $2
      GROUP BY pdm.shooter_id, p.first_name, p.last_name, p.position
      ORDER BY total_pp DESC
    `, [GREEN, CLE]);
    for (const r of grnRaw.rows) {
      console.log(`  vs ${r.shooter_name.padEnd(22)} (${(r.shooter_pos||'?').padEnd(4)}) games=${r.games} totalPP=${Number(r.total_pp).toFixed(1).padStart(7)} totalMM=${Number(r.total_mm).toFixed(1).padStart(6)} lastGame=${r.last_game?.toISOString?.()?.slice(0,10)}`);
    }

    // 6. Aggregated DefenderShooterEffect row Green vs every CLE shooter
    console.log('\n=== DefenderShooterEffect: Green AS DEFENDER vs CLE shooters ===');
    const grnEff = await c.query(`
      SELECT dse.shooter_id, p.first_name||' '||p.last_name AS shooter_name, p.position,
             dse.samples, dse.partial_possessions AS pp,
             dse.shrunk_pts_delta AS pts
      FROM defender_shooter_effects dse
      JOIN players p ON p.id = dse.shooter_id
      WHERE dse.defender_id = $1 AND p.team_id = $2
      ORDER BY dse.samples DESC
    `, [GREEN, CLE]);
    for (const r of grnEff.rows) {
      console.log(`  vs ${r.shooter_name.padEnd(22)} (${(r.position||'?').padEnd(4)}) samples=${Number(r.samples).toFixed(2).padStart(7)} pp=${Number(r.pp).toFixed(2).padStart(7)} ptsDelta=${Number(r.pts).toFixed(3)}`);
    }

  } finally {
    await c.end();
  }
})().catch(err => {
  console.error('FATAL:', err.message);
  console.error(err.stack);
  process.exit(1);
});
