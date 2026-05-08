import { PrismaClient } from "@prisma/client";

async function main() {
  const prisma = new PrismaClient({ log: ["error"] });
  const a = await prisma.matchupAnalysis.findUnique({
    where: { gameId: "cmo5ukn9i023fwzvxjy29efck" },
    select: { generatedAt: true, playerProjections: true },
  });
  if (!a) {
    console.log("no row");
    await prisma.$disconnect();
    return;
  }
  console.log(`generatedAt: ${a.generatedAt.toISOString()}`);
  const projs = (a.playerProjections as unknown[]) ?? [];
  const pp = (projs as Array<Record<string, unknown>>).find(
    (p) => typeof p?.name === "string" && (p.name as string).includes("Pritchard"),
  );
  if (!pp) {
    console.log("no pritchard");
    await prisma.$disconnect();
    return;
  }
  console.log("projectionVersion:", pp.projectionVersion);
  const sps = pp.projections as Array<Record<string, unknown>>;
  const pra = sps.find((sp) => sp.stat === "pra");
  console.log("PRA in saved row:", pra ? `low=${pra.low} mid=${pra.mid} high=${pra.high}` : "none");
  const pts = sps.find((sp) => sp.stat === "points");
  console.log("PTS in saved row:", pts ? `low=${pts.low} mid=${pts.mid} high=${pts.high}` : "none");
  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
