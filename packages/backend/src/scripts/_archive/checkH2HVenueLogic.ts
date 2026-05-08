import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import { computeH2HMonteCarloAnchor } from "../services/analytics/gameH2HMonteCarlo";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  // Tomorrow's PHI@BOS Game 7
  const game = await p.game.findFirst({
    where: {
      homeTeam: { abbreviation: "BOS" },
      awayTeam: { abbreviation: "PHI" },
      date: { gte: new Date() },
    },
  });
  if (!game) {
    console.log("No upcoming PHI@BOS game found");
    process.exit(0);
  }
  console.log(`Testing H2H Monte Carlo for game ${game.id} (PHI@BOS)`);

  // Pretend the model predicted +12.7 / total 215 — same as actual run
  const result = await computeH2HMonteCarloAnchor(p, game.id, 12.7, 215);
  if (!result) {
    console.log("computeH2HMonteCarloAnchor returned null (insufficient sample)");
    process.exit(0);
  }
  console.log("\n--- H2H Monte Carlo result ---");
  console.log(`samples: ${result.samples} (sameVenue=${result.sameVenueSamples}, crossVenue=${result.crossVenueSamples})`);
  console.log(`venueMode: ${result.venueMode}`);
  console.log(`empiricalHomeMargin (BOS perspective): ${result.empiricalHomeMargin.toFixed(2)}`);
  console.log(`80% CI: [${result.ci80.low.toFixed(2)}, ${result.ci80.high.toFixed(2)}]`);
  console.log(`empiricalTotal: ${result.empiricalTotal.toFixed(2)}`);
  console.log(`empiricalWeight: ${(result.empiricalWeight * 100).toFixed(1)}%`);
  console.log(`effectiveSampleSize: ${result.effectiveSampleSize.toFixed(2)} (raw ${result.samples})`);
  console.log(`tonight missing impact: ${result.tonightMissingHomeImpact.toFixed(1)} home, ${result.tonightMissingAwayImpact.toFixed(1)} away`);
  console.log(`avg past missing impact: ${result.avgPastMissingHomeImpact.toFixed(1)} home, ${result.avgPastMissingAwayImpact.toFixed(1)} away`);
  console.log(`marginAdjust to apply: ${result.marginAdjust >= 0 ? "+" : ""}${result.marginAdjust.toFixed(2)} (predicted +12.7 → ${(12.7 + result.marginAdjust).toFixed(1)})`);
  console.log(`totalAdjust to apply:  ${result.totalAdjust >= 0 ? "+" : ""}${result.totalAdjust.toFixed(2)} (predicted 215 → ${(215 + result.totalAdjust).toFixed(1)})`);

  // Expected with BOS-PHI series numbers (BOS at home margins +32, +8, +16; BOS road margins -14, -32, -13):
  // sameVenueSamples = 3 (BOS at home)
  // crossVenueSamples = 3 (BOS on road)
  // Should pick "same-venue" mode → empirical mean ~ +18.7
  // weight = 3/(3+6) = 33% → marginAdjust = 0.33 × (18.7 - 12.7) = +2.0

  await p.$disconnect();
})();
