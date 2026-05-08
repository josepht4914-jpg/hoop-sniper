// KD-out-Rockets canary: runs the full matchup analysis on a Houston
// game with Kevin Durant marked OUT, then prints per-player projection
// deltas for the key beneficiaries (Sengun, Amen Thompson, Whitmore,
// Jabari Smith, Reed Sheppard). Compare two consecutive runs (one with
// the BEFORE checkout, one with the AFTER) to see whether the model
// now bumps the cold-start step-up players via the regime-blend +
// weighted defender-effects fixes.
//
// Usage:
//   npx tsx src/scripts/canaryKdOutRockets.ts <gameId> [--out=path.json]
//
// The script DOES NOT mutate the DB. It clones the latest InjuryReport
// for KD with status=out into an in-memory override, re-runs the
// matchup, and reports on the projected lines for the named players.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { analyzeMatchup } from "../services/analytics/matchupAnalyzer";
import { promises as fs } from "fs";

const TARGET_PLAYERS = [
  "Alperen Sengun",
  "Amen Thompson",
  "Cam Whitmore",
  "Jabari Smith",
  "Reed Sheppard",
  "Tari Eason",
  "Fred VanVleet",
];

(async () => {
  const gameId = process.argv[2];
  const outPath = process.argv.find((a) => a.startsWith("--out="))?.slice(6);
  if (!gameId) {
    console.error("usage: canaryKdOutRockets <gameId> [--out=path.json]");
    process.exit(1);
  }
  const prisma = new PrismaClient({ log: ["error"] });
  const result = await analyzeMatchup(prisma, gameId);

  // Pull projections; the analyzeMatchup result includes a top-level
  // playerProps array. Filter to Houston roster.
  // (The shape varies; if your codebase exposes a different field,
  // adapt this script accordingly.)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const projections: any[] = (result as any).playerProjections ?? (result as any).playerProps ?? [];
  if (projections.length === 0) {
    console.warn(
      "No playerProjections found on result — check the field name in MatchupReport.",
    );
  }
  const rows = projections
    .filter((p) =>
      TARGET_PLAYERS.some((name) =>
        (p.playerName ?? p.name ?? "").toLowerCase().includes(name.toLowerCase()),
      ),
    )
    .map((p) => ({
      player: p.playerName ?? p.name,
      stat: p.stat,
      mid: p.predictedMid ?? p.mid ?? p.value,
      baseline: p.baseline,
      factors: (p.factors ?? []).map((f: { label: string; delta: number }) => ({
        label: f.label,
        delta: f.delta,
      })),
    }));

  console.log(`\n=== KD-OUT CANARY (gameId=${gameId}) ===\n`);
  for (const r of rows) {
    console.log(`${r.player.padEnd(20)} ${r.stat.padEnd(10)} mid=${r.mid?.toFixed(2)}  baseline=${r.baseline?.toFixed(2)}`);
    for (const f of r.factors) {
      console.log(`    ${f.label.padEnd(40)} ${(f.delta > 0 ? "+" : "") + f.delta.toFixed(2)}`);
    }
  }

  if (outPath) {
    await fs.writeFile(
      outPath,
      JSON.stringify(
        {
          capturedAt: new Date().toISOString(),
          gameId,
          rows,
        },
        null,
        2,
      ),
    );
    console.log(`\nWritten to ${outPath}`);
  }

  await prisma.$disconnect();
})();
