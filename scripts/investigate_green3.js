// Part 3: Tonight's game + injury status
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

let raw = fs.readFileSync(path.join(__dirname, '..', 'deploy', '.azure-state.json'), 'utf8');
if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
const cfg = JSON.parse(raw);

(async () => {
  const c = new Client({ connectionString: cfg.databaseUrl, ssl: { rejectUnauthorized: false } });
  await c.connect();
  try {
    // Tonight's game (2026-05-07)
    console.log('=== Games near 2026-05-07 (CLE-DET?) ===');
    const games = await c.query(`
      SELECT g.id, g.date, ht.abbreviation AS home, at.abbreviation AS away
      FROM games g
      JOIN teams ht ON ht.id = g.home_team_id
      JOIN teams at ON at.id = g.away_team_id
      WHERE g.date >= '2026-05-06' AND g.date < '2026-05-09'
        AND (ht.abbreviation IN ('CLE','DET') OR at.abbreviation IN ('CLE','DET'))
      ORDER BY g.date
    `);
    for (const r of games.rows) console.log(`  ${r.date.toISOString()} ${r.away}@${r.home}  id=${r.id}`);

    // Injury status of CLE & DET players
    console.log('\n=== Recent injury reports ===');
    const inj = await c.query(`
      SELECT ir.player_id, ir.status, ir.designation, ir.reported_at,
             p.first_name||' '||p.last_name AS name, t.abbreviation AS team
      FROM injury_reports ir
      JOIN players p ON p.id = ir.player_id
      JOIN teams t ON t.id = p.team_id
      WHERE t.abbreviation IN ('CLE','DET')
        AND ir.reported_at >= '2026-04-25'
      ORDER BY ir.reported_at DESC
      LIMIT 60
    `).catch(e => ({ rows: [], err: e.message }));
    if (inj.err) {
      // Try alternate columns
      console.log('  (trying alt columns)', inj.err);
      const alt = await c.query(`
        SELECT column_name FROM information_schema.columns WHERE table_name='injury_reports'
      `);
      console.log('  injury_reports cols:', alt.rows.map(r => r.column_name).join(', '));
    } else {
      for (const r of inj.rows) {
        console.log(`  ${r.team} ${r.name.padEnd(22)} status=${r.status} desig=${r.designation || ''}  ${r.reported_at.toISOString().slice(0,10)}`);
      }
    }

    // Confirm Green's recent role: does he have any DefenderShooterEffect entries with samples >= 30?
    console.log('\n=== Green\'s aggregate DefenderShooterEffect rows (samples >= 30) ===');
    const grnAll = await c.query(`
      SELECT dse.shooter_id, p.first_name||' '||p.last_name AS shooter,
             p.position, t.abbreviation AS shooter_team,
             dse.samples, dse.shrunk_pts_delta AS pts_delta
      FROM defender_shooter_effects dse
      JOIN players p ON p.id = dse.shooter_id
      LEFT JOIN teams t ON t.id = p.team_id
      WHERE dse.defender_id = 'cmo46rv9y00wvl1hwtbs5qm1c'
        AND dse.samples >= 30
      ORDER BY dse.samples DESC
    `);
    console.log(`  rows: ${grnAll.rows.length}`);
    for (const r of grnAll.rows) {
      console.log(`  vs ${r.shooter.padEnd(22)} (${(r.position||'?').padEnd(4)} ${r.shooter_team || '?'}) samples=${Number(r.samples).toFixed(2)} ptsDelta=${Number(r.pts_delta).toFixed(3)}`);
    }
  } finally {
    await c.end();
  }
})().catch(err => {
  console.error('FATAL:', err.message);
  console.error(err.stack);
});
