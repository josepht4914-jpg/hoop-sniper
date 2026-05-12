// Sample what each post archetype currently generates with a realistic
// SGA pick payload. Use to compare the live output against the
// reference posts (PropKitchen Harper, PropsEdgeAI flex) and identify
// gaps before improving the generators.
//
// Run from packages/backend with: `npx tsx scripts/preview-post-variants.ts`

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
  bookLine: 27.5,
  bookSource: "Underdog",
  modelMid: 30.2,
  modelLow: 26.8,
  modelHigh: 33.4,
  side: "over" as const,
  edge: 2.7,
  edgeMagnitude: 2.7,
  strengthTier: "strong" as const,
  factors: [
    { label: "Recent form", delta: 1.4, detail: "L5: 23, 22, 18, 31, 43 — averaging 27.4" },
    { label: "Matchup", delta: 1.2, detail: "LAL allows 1.18 ePts at the rim, 5th worst in NBA" },
    { label: "Usage", delta: 0.9, detail: "32% usage rate L10, season-high stretch" },
  ],
  last10: 28.1,
  last5: 27.4,
  last3: 30.7,
  recentGames: [
    { value: 28, label: "11/03 @MIN" },
    { value: 25, label: "11/01 NOP" },
    { value: 23, label: "10/29 NOP" },
    { value: 22, label: "10/27 @MEM" },
    { value: 18, label: "10/24 @POR" },
    { value: 31, label: "10/22 DEN" },
    { value: 43, label: "10/19 IND" },
  ],
};

async function main(): Promise<void> {
  const { generateTweetText } = await import("../src/services/social/tweetCopy");
  const { generateAnalyticalTweetText, templateAnalytical } =
    await import("../src/services/social/analyticalTweetCopy");
  const { templateLongFormThread } = await import(
    "../src/services/social/longFormThreadCopy"
  );
  const { renderVariant } = await import("../src/services/social/variants");
  const { pickArchetypeForDate } = await import("../src/services/social/postArchetype");

  // eslint-disable-next-line no-console
  console.log("=".repeat(70));
  console.log("POST ARCHETYPE SAMPLES — Shai over 27.5 PTS @ OKC vs LAL");
  console.log("=".repeat(70));

  // 1. Loud capper (tweetCopy.ts) — uses Claude/Gemini, fall back to template
  console.log("\n--- 1. LOUD-CAPPER (existing, tweetCopy.ts) ---");
  try {
    const text = await generateTweetText(samplePick as Parameters<typeof generateTweetText>[0]);
    console.log(text);
    console.log(`[${text.length} chars]`);
  } catch (err) {
    console.log("(generation failed, no API key fallback yet)", (err as Error).message);
  }

  // 2. Analytical (analyticalTweetCopy.ts) — PropKitchen tight voice
  console.log("\n--- 2. ANALYTICAL (PR #10, analyticalTweetCopy.ts) ---");
  try {
    const text = await generateAnalyticalTweetText(samplePick as Parameters<typeof generateAnalyticalTweetText>[0]);
    console.log(text);
    console.log(`[${text.length} chars]`);
  } catch (err) {
    console.log("(generation failed)", (err as Error).message);
  }

  // 2b. Analytical template fallback (deterministic, no AI)
  console.log("\n--- 2b. ANALYTICAL TEMPLATE (deterministic, no AI) ---");
  const tplText = templateAnalytical(samplePick as Parameters<typeof templateAnalytical>[0]);
  console.log(tplText);
  console.log(`[${tplText.length} chars]`);

  // 2c. Long-form thread template (deterministic, PropKitchen Harper-style)
  console.log("\n--- 2c. LONG-FORM THREAD TEMPLATE (5 tweets, deterministic) ---");
  const thread = templateLongFormThread(samplePick as Parameters<typeof templateLongFormThread>[0]);
  thread.forEach((t, i) => {
    console.log(`Tweet ${i + 1} (${t.length} chars):`);
    console.log(t);
    console.log();
  });

  // 3. variants.ts — clean rotation (v-a / v-b / v-c)
  console.log("\n--- 3. CLEAN VARIANT (variants.ts, v-a/v-b/v-c rotation) ---");
  const cleanText = renderVariant({
    top: [
      {
        gameId: samplePick.gameId,
        gameLabel: samplePick.matchup,
        gameDate: samplePick.gameDate.toISOString(),
        playerId: samplePick.player.id,
        playerName: samplePick.player.name,
        headshotUrl: samplePick.player.headshotUrl,
        teamAbbr: samplePick.player.teamAbbr,
        stat: samplePick.stat,
        side: samplePick.side,
        bookLine: samplePick.bookLine,
        bookSource: samplePick.bookSource,
        modelMid: samplePick.modelMid,
        modelLow: samplePick.modelLow,
        modelHigh: samplePick.modelHigh,
        edge: samplePick.edge,
        sharpAgreement: true,
        expertAgree: 3,
        expertDisagree: 0,
        expertTopRationale: "Strong recent form + soft matchup",
        score: 8.5,
        rationale: "L5: 23/22/18/31/43, 27.4 avg. LAL 5th worst at the rim.",
        strengthTier: samplePick.strengthTier,
      },
    ],
    supplement: [],
    now: new Date(),
  });
  console.log(`[Variant: ${cleanText.variant}]`);
  console.log(cleanText.text);
  console.log(`[${cleanText.text.length} chars]`);

  // 4. Archetype rotation
  console.log("\n--- 4. ARCHETYPE ROTATION (pickArchetypeForDate, next 7 days) ---");
  for (let i = 0; i < 7; i++) {
    const d = new Date();
    d.setDate(d.getDate() + i);
    const archetype = pickArchetypeForDate(d);
    console.log(`${d.toISOString().slice(0, 10)} → ${archetype}`);
  }

  console.log("\n" + "=".repeat(70));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(err);
  process.exit(1);
});
