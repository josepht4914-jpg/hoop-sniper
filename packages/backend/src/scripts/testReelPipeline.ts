// End-to-end smoke test for the multi-scene reel + carousel pipeline.
// Uses synthetic picks (no DB) so the renderer + encoder can be
// validated without prod credentials or a live DB.
//
// Run: `cd packages/backend && npx tsx src/scripts/testReelPipeline.ts`
//
// Outputs (in os.tmpdir()/hoopsniper-test-pipeline/):
//   - scene-1.png through scene-N.png (vertical 1080×1920)
//   - scene-1-square.png through scene-N-square.png (carousel 1080×1080)
//   - reel.mp4 (the encoded multi-scene mp4 with crossfades)
//
// On success, prints the output paths. Open the mp4 in any video
// player and the PNGs in any image viewer to spot-check the look.

import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { buildStoryboard } from "../services/social/reelStoryboard";
import {
  renderScene,
  renderSceneSquare,
} from "../services/social/reelMultiFrame";
import { encodeMultiSceneMp4 } from "../services/social/reelEncoder";
import type { BestBet } from "../services/bestBets/computeBestBets";

const OUT_DIR = path.join(tmpdir(), "hoopsniper-test-pipeline");

// Synthetic picks. Shape matches BestBet from computeBestBets.ts.
// Values picked to exercise the renderer's templates: a strong pick,
// a moderate pick, and a lean pick so all three tier colors fire.
const synthetic: BestBet[] = [
  {
    gameId: "test-1",
    gameLabel: "LAL @ OKC",
    gameDate: new Date().toISOString(),
    playerId: "p1",
    playerName: "LeBron James",
    headshotUrl: null,
    teamAbbr: "LAL",
    stat: "rebounds",
    side: "under",
    bookLine: 6.5,
    bookSource: "DraftKings",
    modelMid: 5.4,
    modelLow: 4.6,
    modelHigh: 6.2,
    edge: -1.1,
    sharpAgreement: true,
    expertAgree: 3,
    expertDisagree: 0,
    expertTopRationale:
      "Sample: Lakers playing small-ball lineups against OKC's pace, LeBron's defensive board share has been ~16% in last 5",
    score: 5.8,
    rationale:
      "model edge 1.1 reb under, last-7 rpg 5.2 vs season 7.1, role shift since trade deadline",
    strengthTier: "strong",
  },
  {
    gameId: "test-2",
    gameLabel: "BOS @ MIA",
    gameDate: new Date().toISOString(),
    playerId: "p2",
    playerName: "Jayson Tatum",
    headshotUrl: null,
    teamAbbr: "BOS",
    stat: "points",
    side: "over",
    bookLine: 27.5,
    bookSource: "FanDuel",
    modelMid: 30.2,
    modelLow: 27.8,
    modelHigh: 32.6,
    edge: 2.7,
    sharpAgreement: false,
    expertAgree: 2,
    expertDisagree: 0,
    expertTopRationale: null,
    score: 3.1,
    rationale: "model edge 2.7 pts over, Heat allowing 27.4 to opposing PFs",
    strengthTier: "moderate",
  },
  {
    gameId: "test-3",
    gameLabel: "DEN @ PHX",
    gameDate: new Date().toISOString(),
    playerId: "p3",
    playerName: "Nikola Jokic",
    headshotUrl: null,
    teamAbbr: "DEN",
    stat: "assists",
    side: "over",
    bookLine: 9.5,
    bookSource: "BetMGM",
    modelMid: 10.4,
    modelLow: 9.1,
    modelHigh: 11.7,
    edge: 0.9,
    sharpAgreement: false,
    expertAgree: 1,
    expertDisagree: 0,
    expertTopRationale: null,
    score: 1.6,
    rationale:
      "model edge 0.9 ast over, Suns allowing top-quartile assist rate to opposing Cs",
    strengthTier: "lean",
  },
];

async function main(): Promise<void> {
  console.log("→ Building storyboard...");
  const storyboard = buildStoryboard({
    top: synthetic,
    gameBets: [],
    now: new Date(),
  });
  console.log(
    `   ${storyboard.scenes.length} scenes, ${storyboard.totalSeconds}s total`,
  );

  await fs.mkdir(OUT_DIR, { recursive: true });

  console.log("→ Rendering scenes (vertical + square in parallel)...");
  const t0 = Date.now();
  const [verticalPngs, squarePngs] = await Promise.all([
    Promise.all(storyboard.scenes.map((s) => renderScene(s))),
    Promise.all(storyboard.scenes.map((s) => renderSceneSquare(s))),
  ]);
  console.log(`   rendered in ${Date.now() - t0}ms`);

  for (let i = 0; i < verticalPngs.length; i++) {
    const v = path.join(OUT_DIR, `scene-${i + 1}.png`);
    const sq = path.join(OUT_DIR, `scene-${i + 1}-square.png`);
    await fs.writeFile(v, verticalPngs[i]);
    await fs.writeFile(sq, squarePngs[i]);
    console.log(`   wrote ${v} (${verticalPngs[i].length} bytes)`);
    console.log(`   wrote ${sq} (${squarePngs[i].length} bytes)`);
  }

  console.log("→ Encoding multi-scene mp4...");
  const t1 = Date.now();
  const { mp4Path, cleanup } = await encodeMultiSceneMp4({
    scenes: verticalPngs.map((png, i) => ({
      png,
      durationSec: storyboard.durations[i],
    })),
    filenamePrefix: "hoopsniper-test",
  });
  console.log(`   encoded in ${Date.now() - t1}ms`);

  // Don't cleanup yet — move the mp4 to the test output dir so the
  // user can find it.
  const finalMp4 = path.join(OUT_DIR, "reel.mp4");
  await fs.copyFile(mp4Path, finalMp4);
  const stat = await fs.stat(finalMp4);
  console.log(`   final: ${finalMp4} (${(stat.size / 1024).toFixed(1)} KB)`);

  await cleanup();

  console.log("");
  console.log("✓ Test pipeline complete. Outputs in:");
  console.log(`   ${OUT_DIR}`);
  console.log("");
  console.log("Open reel.mp4 in any player to inspect. Open the PNGs to");
  console.log("see what the IG carousel slides will look like.");
}

main().catch((err) => {
  console.error("FAILED:", err);
  process.exit(1);
});
