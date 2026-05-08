// Quantify how much the 32-pt / 41-PRA game (4/26 vs PHI) inflates each
// factor input that's currently mean-based. Compares "as-is" splits to
// "outlier-removed" splits using the same logic the projector uses.
import { PrismaClient } from "@prisma/client";

async function main() {
  const prisma = new PrismaClient({ log: ["error"] });
  const player = await prisma.player.findFirst({
    where: { lastName: { contains: "Pritchard", mode: "insensitive" } },
  });
  if (!player) {
    await prisma.$disconnect();
    return;
  }

  const logs = await prisma.playerGameLog.findMany({
    where: { playerId: player.id, minutes: { gt: 0 } },
    include: { game: { select: { date: true, homeTeamId: true, awayTeamId: true } } },
    orderBy: { game: { date: "desc" } },
    take: 50,
  });

  // Take last 30 played games (the typical splits sample for an active player).
  const window = logs.slice(0, 30);
  const outlierIdx = window.findIndex(
    (g) => (g.points ?? 0) >= 30 && g.game.date.toISOString().startsWith("2026-04-26"),
  );
  const withOutlier = window;
  const withoutOutlier = window.filter((_, i) => i !== outlierIdx);
  const phiId = window.find((g) => g.game.date.toISOString().startsWith("2026-04-26"))?.game.awayTeamId;

  function splits(arr: typeof window) {
    // Heavy/light minutes split — same logic projector uses.
    const meanMin =
      arr.reduce((s, g) => s + (g.minutes ?? 0), 0) / arr.length;
    const heavy = arr.filter((g) => (g.minutes ?? 0) >= meanMin + 1);
    const light = arr.filter((g) => (g.minutes ?? 0) < meanMin - 1);
    // Home/road split based on whether the player's team was home.
    const home = arr.filter((g) => g.game.homeTeamId === player!.teamId);
    const road = arr.filter((g) => g.game.homeTeamId !== player!.teamId);
    // vs-this-opponent (PHI) split.
    const vsPhi = arr.filter(
      (g) => g.game.homeTeamId === phiId || g.game.awayTeamId === phiId,
    );
    function mean(g: typeof arr, key: "points" | "rebounds" | "assists") {
      if (!g.length) return { val: 0, n: 0 };
      return {
        val: g.reduce((s, x) => s + ((x[key] ?? 0) as number), 0) / g.length,
        n: g.length,
      };
    }
    return {
      heavy: { mpg: heavy.reduce((s, g) => s + (g.minutes ?? 0), 0) / (heavy.length || 1), pts: mean(heavy, "points"), n: heavy.length },
      light: { mpg: light.reduce((s, g) => s + (g.minutes ?? 0), 0) / (light.length || 1), pts: mean(light, "points"), n: light.length },
      home: mean(home, "points"),
      road: mean(road, "points"),
      vsPhi: mean(vsPhi, "points"),
    };
  }

  const a = splits(withOutlier);
  const b = splits(withoutOutlier);

  console.log("Pritchard splits (last 30 played games)");
  console.log("=".repeat(72));
  console.log(`${"".padEnd(20)} ${"as-is".padStart(14)} ${"if 41 game removed".padStart(20)} ${"shift".padStart(10)}`);

  function row(label: string, ax: { val: number; n: number }, bx: { val: number; n: number }) {
    const shift = ax.val - bx.val;
    console.log(
      `${label.padEnd(20)} ${ax.val.toFixed(2).padStart(8)} (n=${ax.n})   ${bx.val.toFixed(2).padStart(8)} (n=${bx.n})        ${shift >= 0 ? "+" : ""}${shift.toFixed(2).padStart(6)}`,
    );
  }
  row("road PPG", a.road, b.road);
  row("home PPG", a.home, b.home);
  row("vs PHI PPG", a.vsPhi, b.vsPhi);
  row("heavy-min PPG", a.heavy.pts, b.heavy.pts);
  row("light-min PPG", a.light.pts, b.light.pts);

  // Now feed each scenario through the same factor math the projector
  // uses. Baseline is held constant (median doesn't change here) so the
  // delta is the factor leakage from the outlier.
  function points(label: string, sp: ReturnType<typeof splits>) {
    const baseline = 15.6;
    const adjRoad = Math.min(baseline * 0.12, Math.max(-baseline * 0.12, (sp.road.val - sp.home.val) * 0.3));
    const heavyAdj = Math.min(baseline * 0.08, Math.max(-baseline * 0.08, (sp.heavy.pts.val - sp.light.pts.val) * 0.10));
    const vsOppDelta = sp.vsPhi.val - baseline;
    const vsW = sp.vsPhi.n / (sp.vsPhi.n + 4);
    const vsAdj = Math.min(baseline * 0.18, Math.max(-baseline * 0.18, vsOppDelta * 0.4 * vsW));
    const closeout = baseline * 0.035;
    const sum = adjRoad + heavyAdj + vsAdj + closeout;
    console.log(`\n${label}:`);
    console.log(`  road bonus: +${adjRoad.toFixed(2)}`);
    console.log(`  heavy-min:  +${heavyAdj.toFixed(2)}`);
    console.log(`  vs PHI:     ${vsAdj.toFixed(2)}`);
    console.log(`  closeout:   +${closeout.toFixed(2)}`);
    console.log(`  net:        ${sum > 0 ? "+" : ""}${sum.toFixed(2)} → mid = baseline ${baseline} ${sum >= 0 ? "+" : ""}${sum.toFixed(2)} = ${(baseline + sum).toFixed(1)}`);
  }
  points("Points projection AS-IS", a);
  points("Points projection IF 32-pt game were a normal 14-pt game", b);
  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
