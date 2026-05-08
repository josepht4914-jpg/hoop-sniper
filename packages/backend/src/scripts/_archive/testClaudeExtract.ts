// Test the Claude extraction in isolation with a known-good text snippet.
import dotenv from "dotenv";
dotenv.config({ override: true });
import { claudeMessage } from "../services/ai/claude";

const TEST_TEXTS = [
  "Tatum over 25.5 PRA looks like the easiest pick of the night. Closeout vs PHI.",
  "Pritchard 3pt over 4.5 still has value at most books. Hot streak. Brown under 26.5 if Maxey plays.",
  "I'm hammering Maxey over 24.5 points tonight",
];

const SYSTEM = `You extract NBA player prop picks from prose.

Input: a snippet of free-form text (Reddit comment, article paragraph, etc.)
that may contain prop picks for an NBA game. Each pick is a recommendation
on a player stat with an over/under decision against a line.

Output: a JSON array of picks. Each pick has:
- playerName: the player's name as written in the source (string)
- stat: one of "points", "rebounds", "assists", "threes", "pra"
- side: "over" or "under" (or null if no clear side)
- line: the numeric line if quoted (e.g. 25.5), or null if not quoted
- rationale: a short (≤30 word) summary of WHY they like the pick, if given
- confidence: 0..1, how clear and well-supported the pick is in the text

ONLY include picks that are about NBA player props. Skip team props, parlays
of more than 2 legs (too generic), and game-level totals/spreads. Skip vague
statements like "Tatum looks good tonight" with no stat or line.

Return ONLY the JSON array, no surrounding prose. If the text contains no
qualifying picks, return [].`;

async function main() {
  for (const text of TEST_TEXTS) {
    console.log(`\n--- INPUT: "${text}"`);
    try {
      const r = await claudeMessage(text, {
        system: SYSTEM,
        maxTokens: 800,
        temperature: 0.1,
        model: "claude-haiku-4-5-20251001",
      });
      console.log(`OUTPUT (model=${r.model}):`);
      console.log(r.text);
    } catch (e) {
      console.log(`ERROR: ${(e as Error).message}`);
    }
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
