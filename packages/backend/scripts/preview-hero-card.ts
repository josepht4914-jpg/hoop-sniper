// Renders a sample hero pick card with a realistic SGA / OKC / UNDER 24.5
// PTS payload so we can visually verify the heroCardRenderer output
// without running the full digest pipeline.
//
// Run from packages/backend with: `npx tsx scripts/preview-hero-card.ts`
// Output: <packages/backend>/tmp/sample-hero.png

import { promises as fs } from "node:fs";
import path from "node:path";

async function main(): Promise<void> {
  // Dynamic import so the renderer's lazy resvg load + module-load
  // asset reads happen at runtime (not at script parse time).
  const { renderHeroPickCard } = await import("../src/services/social/heroCardRenderer");

  // Sample pick. NBA CDN player id 1628983 = Shai Gilgeous-Alexander.
  // Headshot URL uses the 260x190 size — the renderer transparently
  // upgrades to 1040x760 internally, matching what the live pipeline
  // does. The 7 recent games are made-up but realistic, with values
  // that put roughly half under the 24.5 line so the UNDER call has
  // visible support.
  const samplePick = {
    gameId: "sample-game-okc-lal",
    gameDate: new Date(),
    matchup: "LAL @ OKC",
    homeTeamAbbr: "OKC",
    awayTeamAbbr: "LAL",
    player: {
      id: "1628983",
      name: "Shai Gilgeous-Alexander",
      teamAbbr: "OKC",
      headshotUrl: "https://cdn.nba.com/headshots/nba/latest/260x190/1628983.png",
    },
    stat: "points" as const,
    statLabel: "PTS",
    bookLine: 24.5,
    bookSource: "Underdog",
    modelMid: 22.1,
    modelLow: 19.4,
    modelHigh: 25.2,
    side: "under" as const,
    edge: -2.4,
    edgeMagnitude: 2.4,
    strengthTier: "strong" as const,
    factors: [
      { label: "Pace down", delta: -1.4, detail: "LAL bottom-5 pace, -4% poss" },
      { label: "Matchup", delta: -1.2, detail: "LAL #3 def vs PGs, -8% TS allowed" },
      { label: "Foul trouble", delta: -0.7, detail: "vs LAL: 4.0 fouls/g career" },
    ],
    last10: 23.1,
    last5: 21.8,
    last3: 20.0,
    recentGames: [
      { value: 21, label: "05/09 @MIN" },
      { value: 19, label: "05/07 MIN" },
      { value: 26, label: "05/05 @MIN" },
      { value: 22, label: "05/01 NOP" },
      { value: 18, label: "04/29 NOP" },
      { value: 24, label: "04/27 @NOP" },
      { value: 23, label: "04/24 @NOP" },
    ],
  };

  // eslint-disable-next-line no-console
  console.log("Rendering sample hero card (SGA UNDER 24.5 PTS, LAL @ OKC)...");
  const png = await renderHeroPickCard(samplePick);

  // Output to packages/backend/tmp/sample-hero.png. Script lives at
  // packages/backend/scripts/, so go up one level.
  const outDir = path.resolve(__dirname, "..", "tmp");
  await fs.mkdir(outDir, { recursive: true });
  const file = path.join(outDir, "sample-hero.png");
  await fs.writeFile(file, png);
  // eslint-disable-next-line no-console
  console.log(`Wrote ${file} (${(png.length / 1024).toFixed(0)} kB)`);
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
