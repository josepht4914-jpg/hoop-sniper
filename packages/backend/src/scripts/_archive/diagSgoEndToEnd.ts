// Run the actual fetchSportsGameOddsNba parser end-to-end and see
// how many BookLine entries we extract. Compares against the live API
// response so we can see if the parser is dropping lines silently.
import dotenv from "dotenv";
dotenv.config({ override: false });
import { fetchSportsGameOddsNba } from "../services/lines/sportsbookLines";

(async () => {
  const r = await fetchSportsGameOddsNba({ forceRefresh: true });
  console.log(`Total BookLine entries from SGO: ${r.lines.length}`);
  console.log(`Errors: ${JSON.stringify(r.errors)}`);

  const byMarket = new Map<string, number>();
  const byBook = new Map<string, number>();
  for (const l of r.lines) {
    byMarket.set(l.market, (byMarket.get(l.market) ?? 0) + 1);
    byBook.set(l.book, (byBook.get(l.book) ?? 0) + 1);
  }
  console.log("\n=== By market ===");
  for (const [m, c] of [...byMarket.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${m.padEnd(35)}  ${c}`);
  }
  console.log("\n=== By book ===");
  for (const [b, c] of [...byBook.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${b.padEnd(20)}  ${c}`);
  }
  console.log("\n=== Sample player props (first 5) ===");
  const playerProps = r.lines.filter((l) => l.market.startsWith("player_")).slice(0, 5);
  for (const l of playerProps) {
    console.log(`  ${l.playerName?.padEnd(25)}  ${l.market.padEnd(20)}  ${l.line}  side=${l.side}  book=${l.book}`);
  }
})();
