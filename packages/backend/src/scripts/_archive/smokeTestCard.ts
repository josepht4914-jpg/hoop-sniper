// Smoke test for the card renderer. Builds a fake SelectedPick and renders
// it to /tmp/smoke-card.png. Run via:
//   npx tsx src/scripts/smokeTestCard.ts
// Then open the PNG to eyeball the layout.

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderPickCard } from "../services/social/cardRenderer";
import type { SelectedPick } from "../services/social/pickSelector";

const fakePick: SelectedPick = {
  gameId: "fake-game",
  gameDate: new Date(),
  matchup: "OKC @ MIN",
  homeTeamAbbr: "MIN",
  awayTeamAbbr: "OKC",
  player: {
    id: "fake-player",
    name: "Karl-Anthony Towns",
    teamAbbr: "MIN",
    headshotUrl: "https://cdn.nba.com/headshots/nba/latest/260x190/1626157.png",
  },
  stat: "pra",
  statLabel: "PRA",
  bookLine: 39.5,
  bookSource: "Underdog",
  modelMid: 43.7,
  modelLow: 36.2,
  modelHigh: 51.1,
  side: "over",
  edge: 4.2,
  edgeMagnitude: 4.2,
  strengthTier: "strong",
  factors: [
    { label: "Owns this matchup", delta: 2.1, detail: "Vs OKC: 28.3 PPG over 4 games (season 22.2, +6.1)." },
    { label: "Closeout opportunity", delta: 1.5, detail: "Team leads the series and can close it out tonight." },
    { label: "Recent form up", delta: 1.4, detail: "Last 10: 26.8 PRA vs season 22.2 (+4.6)." },
  ],
  last10: 26.8,
  last5: 28.4,
  last3: 30.1,
  recentGames: [
    { value: 41, label: "Apr 18" },
    { value: 38, label: "Apr 20" },
    { value: 45, label: "Apr 22" },
    { value: 32, label: "Apr 24" },
    { value: 47, label: "Apr 26" },
    { value: 44, label: "Apr 27" },
    { value: 40, label: "Apr 28" },
    { value: 36, label: "Apr 29" },
  ],
};

(async () => {
  console.time("render");
  const png = await renderPickCard(fakePick);
  console.timeEnd("render");
  const out = join(tmpdir(), "smoke-card.png");
  writeFileSync(out, png);
  console.log(`Wrote ${png.byteLength} bytes to ${out}`);
})();
