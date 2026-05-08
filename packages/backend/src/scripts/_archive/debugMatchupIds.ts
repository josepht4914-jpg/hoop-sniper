// Diagnose what players the matchup explorer's IDs actually point to,
// since the user reported "Giannis vs OG" but the surfaced IDs were
// off=203507 def=1641725 — and 1641725 is in the 2024-25 rookie ID
// range, not OG (whose actual NBA personId is 1628384).
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const candidates = ["203507", "1641725", "1628384"];
  for (const id of candidates) {
    const player = await p.player.findFirst({
      where: { externalId: `nba_player_${id}` },
      select: {
        firstName: true,
        lastName: true,
        externalId: true,
        team: { select: { abbreviation: true } },
      },
    });
    if (player) {
      console.log(
        `nba_player_${id} → ${player.firstName} ${player.lastName} (${player.team?.abbreviation ?? "FA"})`,
      );
    } else {
      console.log(`nba_player_${id} → NOT FOUND in DB`);
    }
  }

  // Also check: how many PlayerDefenderMatchup rows exist for this pair
  // in either direction?
  const giannis = await p.player.findFirst({
    where: { externalId: "nba_player_203507" },
    select: { id: true },
  });
  const og = await p.player.findFirst({
    where: { externalId: "nba_player_1628384" }, // real OG ID
    select: { id: true },
  });
  if (giannis && og) {
    const giannisVsOg = await p.playerDefenderMatchup.count({
      where: { shooterId: giannis.id, defenderId: og.id },
    });
    const ogVsGiannis = await p.playerDefenderMatchup.count({
      where: { shooterId: og.id, defenderId: giannis.id },
    });
    console.log(`\nGiannis (${giannis.id}) shooting on OG (${og.id}): ${giannisVsOg} games`);
    console.log(`OG shooting on Giannis: ${ogVsGiannis} games`);
  } else {
    console.log("\nCouldn't resolve Giannis or real-OG to internal IDs.");
  }
  await p.$disconnect();
})();
