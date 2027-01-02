import type { BookLine } from "./sportsbookLines";

// Inspect every side before choosing a representative. A later matching row
// must never reinstate a book whose two main prices already disagreed.
export function consistentGameQuotes(
  quotes: BookLine[], market: "spread" | "total", homeTeam: string, awayTeam: string,
): BookLine[] {
  const home = homeTeam.trim().toUpperCase();
  const away = awayTeam?.trim().toUpperCase();
  const byBook = new Map<string, { value: number; quote: BookLine } | null>();
  const alternates: BookLine[] = [];
  for (const q of quotes) {
    if (q.market !== market || !q.book?.trim() || q.line == null || !Number.isFinite(q.line)) continue;
    const book = q.book.trim();
    const key = book.toLowerCase();
    const team = q.team?.trim().toUpperCase();
    let value = q.line;
    if (market === "spread") {
      if (!team || (team !== home && team !== away)) continue;
      if (team === away) value = -value;
    } else if (value <= 0) continue;

    const quote = { ...q, book, ...(market === "spread" ? { team } : {}) };
    if (quote.isAlternate) {
      alternates.push(quote);
      continue;
    }
    const prior = byBook.get(key);
    if (prior === null) continue;
    if (prior && prior.value !== value) byBook.set(key, null);
    else if (!prior || (market === "spread" && q.line < 0)) byBook.set(key, { value, quote });
  }
  const main: BookLine[] = [];
  for (const [key, entry] of byBook) {
    if (!entry) continue;
    const q = entry.quote;
    if (market !== "total" || q.side == null) {
      main.push(q);
      continue;
    }
    // Saved totals support either lean. Only collapse an exact pair and
    // never attach a single direction's American price to both sides.
    if (q.side !== "over" && q.side !== "under") continue;
    if (!quotes.some(other => other.market === market && !other.isAlternate &&
        other.book?.trim().toLowerCase() === key && other.line === q.line && other.fetchedAt === q.fetchedAt &&
        other.side === (q.side === "over" ? "under" : "over"))) continue;
    const neutral = { ...q };
    delete neutral.side;
    delete neutral.oddsAmerican;
    main.push(neutral);
  }
  return main.concat(alternates);
}
