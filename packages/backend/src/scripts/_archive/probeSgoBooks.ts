// Probe SportsGameOdds free tier to verify which bookmakers it actually
// includes. The pricing page advertises "9 Bookmakers" on Amateur but
// never lists them — we need to know if DK / FanDuel / BetMGM are
// among the 9 before committing 2-3 hrs to integration.
//
// Setup:
//   1. Sign up at https://sportsgameodds.com/pricing → "Get Free API Key"
//      (the Amateur tier — no credit card needed)
//   2. Paste the key into .env as: SGO_API_KEY=your_key_here
//      (or run the script with: SGO_API_KEY=your_key_here npx tsx ...)
//   3. Run: npx tsx src/scripts/probeSgoBooks.ts
//
// Output: a list of every bookmaker that appears in tonight's NBA events,
// flagged ✅ if it's a major US book (DK, FanDuel, BetMGM, Caesars,
// ESPN BET, Pinnacle), so you can decide at a glance whether the free
// tier is worth integrating.
import dotenv from "dotenv";
dotenv.config({ override: true });

const MAJOR_US_BOOKS = new Set([
  "draftkings",
  "fanduel",
  "betmgm",
  "caesars",
  "espn bet",
  "espnbet",
  "pinnacle",
]);

(async () => {
  const apiKey = process.env.SGO_API_KEY;
  if (!apiKey) {
    console.error(
      "Missing SGO_API_KEY env var. Set it in .env or pass inline:\n  SGO_API_KEY=your_key npx tsx src/scripts/probeSgoBooks.ts",
    );
    process.exit(1);
  }
  // Hit the events endpoint with NBA + odds-available filter. Free
  // tier returns whatever subset of bookmakers it has.
  const url = "https://api.sportsgameodds.com/v2/events/?leagueID=NBA&oddsAvailable=true";
  console.log(`Fetching ${url}\n`);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { "X-Api-Key": apiKey, Accept: "application/json" },
    });
  } catch (e) {
    console.error("Network error:", (e as Error).message);
    process.exit(1);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(`HTTP ${res.status} ${res.statusText}`);
    console.error(`Body: ${body.slice(0, 500)}`);
    process.exit(1);
  }
  const json = (await res.json()) as {
    data?: Array<{
      eventID?: string;
      teams?: { home?: { names?: { short?: string } }; away?: { names?: { short?: string } } };
      odds?: Record<string, unknown>;
    }>;
    success?: boolean;
    nextCursor?: string;
  };
  const events = json.data ?? [];
  console.log(`Returned ${events.length} NBA events\n`);
  if (events.length === 0) {
    console.log("Note: no events returned. Could be: between seasons, free tier excludes NBA today, or auth scope issue.");
    process.exit(0);
  }
  // Walk every event and harvest bookmaker IDs from the odds object.
  // SGO odds keys are like "{statID}-{betType}-{periodID}-{sideID}";
  // each side has nested { byBookmaker: { <bookmakerId>: { ... } } }.
  const allBooks = new Map<string, number>(); // bookmakerId → occurrences
  const propMarkets = new Set<string>(); // distinct stat keys
  let totalPropsFromMajorBooks = 0;
  for (const ev of events) {
    const odds = ev.odds ?? {};
    for (const [oddKey, oddVal] of Object.entries(odds)) {
      // Track stat keys to see what markets the free tier exposes
      // (points, rebounds, assists, etc).
      const statId = oddKey.split("-")[0];
      if (statId) propMarkets.add(statId);
      const byBookmaker =
        (oddVal as { byBookmaker?: Record<string, unknown> })?.byBookmaker ?? {};
      for (const bid of Object.keys(byBookmaker)) {
        allBooks.set(bid, (allBooks.get(bid) ?? 0) + 1);
        if (MAJOR_US_BOOKS.has(bid.toLowerCase())) totalPropsFromMajorBooks++;
      }
    }
  }
  console.log("=== Bookmakers seen in free-tier response ===");
  const sorted = [...allBooks.entries()].sort((a, b) => b[1] - a[1]);
  for (const [book, count] of sorted) {
    const flag = MAJOR_US_BOOKS.has(book.toLowerCase()) ? "✅" : "  ";
    console.log(`  ${flag} ${book.padEnd(25)} ${count} odd entries`);
  }
  console.log(`\nTotal books: ${allBooks.size}`);
  console.log(`Major-US-book entries: ${totalPropsFromMajorBooks}`);
  console.log(`\n=== Markets / stat IDs seen ===`);
  console.log(`  ${[...propMarkets].sort().slice(0, 40).join(", ")}`);
  if (propMarkets.size > 40) console.log(`  ... and ${propMarkets.size - 40} more`);

  // Verdict
  const hasAnyMajor = sorted.some(([b]) => MAJOR_US_BOOKS.has(b.toLowerCase()));
  console.log("\n=== VERDICT ===");
  if (hasAnyMajor) {
    console.log("✅ Free tier includes at least one major US book — SGO worth integrating.");
  } else {
    console.log("❌ Free tier returned NO major US books (DK / FanDuel / BetMGM / Caesars / ESPN BET / Pinnacle).");
    console.log("   Cross-validation against The Odds API would be noisy (different markets, not different opinions on same line).");
    console.log("   Recommendation: skip SGO. Stick with Odds API paid + Underdog (fixed backoff).");
  }
})();
