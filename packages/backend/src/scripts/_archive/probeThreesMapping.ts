// Verify whether Underdog AND SGO actually expose threes lines for
// tonight's slate, and confirm our market-name mapping covers what
// they emit. The diagnostic showed 0/15 threes captured — either
// the books don't offer it OR our mapping is broken.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";
import {
  fetchUnderdogNba,
  fetchSportsGameOddsNba,
} from "../services/lines/sportsbookLines";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  console.log("=== Underdog ===");
  const ud = await fetchUnderdogNba({ forceRefresh: true });
  if (ud.errors.length > 0) console.log("errors:", ud.errors);
  const udMarkets = new Map<string, number>();
  for (const l of ud.lines) udMarkets.set(l.market, (udMarkets.get(l.market) ?? 0) + 1);
  console.log("markets seen:");
  for (const [m, n] of [...udMarkets].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${m.padEnd(20)} ${n}`);
  }
  const udThrees = ud.lines.filter((l) => l.market === "player_threes");
  console.log(`\nUnderdog threes lines: ${udThrees.length}`);
  for (const l of udThrees.slice(0, 5)) {
    console.log(`  ${l.playerName?.padEnd(22)} line=${l.line} ${l.book}`);
  }

  console.log("\n=== SGO ===");
  const sgo = await fetchSportsGameOddsNba({ forceRefresh: true });
  if (sgo.errors.length > 0) console.log("errors:", sgo.errors);
  const sgoMarkets = new Map<string, number>();
  for (const l of sgo.lines) sgoMarkets.set(l.market, (sgoMarkets.get(l.market) ?? 0) + 1);
  console.log("markets seen:");
  for (const [m, n] of [...sgoMarkets].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${m.padEnd(20)} ${n}`);
  }
  const sgoThrees = sgo.lines.filter((l) => l.market === "player_threes");
  console.log(`\nSGO threes lines: ${sgoThrees.length}`);
  for (const l of sgoThrees.slice(0, 5)) {
    console.log(`  ${l.playerName?.padEnd(22)} line=${l.line} ${l.book}`);
  }
  await p.$disconnect();
})();
