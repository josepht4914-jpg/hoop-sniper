import { PrismaClient } from "@prisma/client";

async function main() {
  const prisma = new PrismaClient({ log: ["error"] });
  // Find any cached MatchupAnalysis whose playerProjections JSON mentions Dosunmu.
  const all = await prisma.matchupAnalysis.findMany({
    orderBy: { generatedAt: "desc" },
    take: 50,
    include: { game: { select: { date: true, homeTeam: true, awayTeam: true } } },
  });
  let found = 0;
  for (const a of all) {
    const pp = (a.playerProjections as unknown[]) ?? [];
    const projArr = Array.isArray(pp) ? (pp as Record<string, unknown>[]) : [];
    const dosun = projArr.find(
      (p) =>
        typeof p?.name === "string" &&
        (p.name as string).toLowerCase().includes("dosunmu"),
    );
    if (!dosun) continue;
    found++;
    const projections = dosun.projections as Array<Record<string, unknown>> | undefined;
    let pts = 0, reb = 0, ast = 0;
    if (projections) {
      for (const p of projections) {
        if (p.stat === "points") pts = (p.mid as number) ?? 0;
        if (p.stat === "rebounds") reb = (p.mid as number) ?? 0;
        if (p.stat === "assists") ast = (p.mid as number) ?? 0;
      }
    }
    const pra = pts + reb + ast;
    console.log(
      `\n=== ${a.game.homeTeam.abbreviation} vs ${a.game.awayTeam.abbreviation} on ${a.game.date.toISOString().slice(0, 10)} (gen ${a.generatedAt.toISOString()}) ===`,
    );
    console.log(`  team=${dosun.teamAbbr} | PTS mid=${pts} REB mid=${reb} AST mid=${ast} | PRA=${pra.toFixed(1)}`);
    if (projections) {
      for (const p of projections) {
        const stat = p.stat as string;
        const factors = (p.factors as Array<{label: string; delta: number}> | undefined) ?? [];
        console.log(`    ${stat} mid=${p.mid} baseline=${p.baseline} factors:`);
        for (const f of factors) {
          console.log(`      ${f.label.padEnd(28)} ${f.delta >= 0 ? "+" : ""}${f.delta.toFixed(2)}`);
        }
      }
    }
  }
  console.log(`\nfound ${found} cached projections`);
  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
