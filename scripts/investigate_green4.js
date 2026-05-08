const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
let raw = fs.readFileSync(path.join(__dirname, '..', 'deploy', '.azure-state.json'), 'utf8');
if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
const cfg = JSON.parse(raw);
const STRUS = 'cmo46qago001zl1hwts8ir6r0';
const DET = 'cmnt4ovzj00086jlgatcs74ul';
(async () => {
  const c = new Client({ connectionString: cfg.databaseUrl, ssl: { rejectUnauthorized: false } });
  await c.connect();
  console.log('=== Strus shooter (CLE) vs DET defenders [DefenderShooterEffect] ===');
  const r = await c.query(`
    SELECT dse.samples, dse.shrunk_pts_delta AS pts, p.first_name||' '||p.last_name AS name, p.position
    FROM defender_shooter_effects dse JOIN players p ON p.id = dse.defender_id
    WHERE dse.shooter_id=$1 AND p.team_id=$2 ORDER BY samples DESC
  `, [STRUS, DET]);
  for (const x of r.rows) console.log(`  ${x.name.padEnd(22)} (${(x.position||'?').padEnd(4)}) samples=${Number(x.samples).toFixed(2)} ptsDelta=${Number(x.pts).toFixed(3)}`);
  await c.end();
})().catch(e => console.error(e));
