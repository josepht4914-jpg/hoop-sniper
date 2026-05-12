// Renders a sample hero pick card with hand-crafted mock data so we can
// preview the design without going through the full digest pipeline.
// Writes to <repoRoot>/tmp/hero-card-sample.png.

import { promises as fs } from "node:fs";
import path from "node:path";

async function main(): Promise<void> {
  const { renderHeroPickCard } = await import("../src/services/social/heroCardRenderer");

  const samplePick = {
    gameId: "sample-game",
    gameDate: new Date(),
    matchup: "OKC @ LAL",
    homeTeamAbbr: "LAL",
    awayTeamAbbr: "OKC",
    player: {
      id: "lebron",
      name: "LeBron James",
      teamAbbr: "LAL",
      // NBA CDN headshot. 260x190 is the standard size the rest of the app
      // uses; heroCardRenderer transparently upgrades to 1040x760 internally.
      headshotUrl: "https://cdn.nba.com/headshots/nba/latest/260x190/2544.png",
    },
    stat: "points" as const,
    statLabel: "PTS",
    bookLine: 21.5,
    bookSource: "Underdog",
    modelMid: 24.8,
    modelLow: 22.0,
    modelHigh: 27.5,
    side: "over" as const,
    edge: 3.3,
    edgeMagnitude: 3.3,
    strengthTier: "strong" as const,
    factors: [
      { label: "Recent form", delta: 3.4, detail: "L5 avg 27.4 PTS, +5.0 vs season" },
      { label: "Pace", delta: 1.2, detail: "OKC 4th fastest, +6% poss" },
      { label: "Usage spike", delta: 1.5, detail: "Davis out, +4% usg projected" },
    ],
    last10: 26.2,
    last5: 27.4,
    last3: 25.7,
    recentGames: [
      { value: 19, label: "05/09 OKC" },
      { value: 23, label: "05/07 @OKC" },
      { value: 27, label: "05/05 @OKC" },
      { value: 28, label: "05/01 @HOU" },
      { value: 25, label: "04/29 @HOU" },
      { value: 29, label: "04/24 @HOU" },
      { value: 28, label: "04/21 HOU" },
    ],
  };

  // eslint-disable-next-line no-console
  console.log("Rendering hero card sample...");
  const png = await renderHeroPickCard(samplePick);
  const outDir = path.resolve(__dirname, "..", "..", "..", "tmp");
  await fs.mkdir(outDir, { recursive: true });
  const file = path.join(outDir, "hero-card-sample.png");
  await fs.writeFile(file, png);
  // eslint-disable-next-line no-console
  console.log(`Wrote ${file} (${(png.length / 1024).toFixed(0)} kB)`);
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
