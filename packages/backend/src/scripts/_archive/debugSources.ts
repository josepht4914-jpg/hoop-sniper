import dotenv from "dotenv";
dotenv.config({ override: true });

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36";

const URLS = [
  "https://www.covers.com/picks/nba",
  "https://www.covers.com/sports/nba/matchups",
  "https://www.sportsgambler.com/betting-tips/",
  "https://www.fantasypros.com/nba/projections/overall.php",
  "https://www.actionnetwork.com/nba",
];

const PLAYER_NAMES = [
  "Tatum", "Brown", "Maxey", "Pritchard", "George", "Embiid", "White", "Hauser",
  "Drummond", "Edgecombe", "Oubre", "Grimes", "Jokic", "Murray", "Edwards",
  "Randle", "Reid", "McDaniels", "Dosunmu", "Hyland",
];

function htmlToText(html: string): string {
  let text = html.replace(/<script[\s\S]*?<\/script>/gi, " ");
  text = text.replace(/<style[\s\S]*?<\/style>/gi, " ");
  text = text.replace(/<\/(p|div|li|h[1-6]|br)\s*\/?>/gi, "\n");
  text = text.replace(/<[^>]+>/g, " ");
  text = text.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  return text.replace(/[ \t]+/g, " ").replace(/\n+/g, "\n").trim();
}

(async () => {
  for (const url of URLS) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": BROWSER_UA } });
      if (!res.ok) {
        console.log(`${res.status} ${url}`);
        continue;
      }
      const html = await res.text();
      const text = htmlToText(html);
      const lower = text.toLowerCase();
      const hits: Record<string, number> = {};
      for (const n of PLAYER_NAMES) {
        const re = new RegExp(`\\b${n.toLowerCase()}\\b`, "g");
        const m = lower.match(re);
        if (m) hits[n] = m.length;
      }
      console.log(`\n${url}`);
      console.log(`  total text: ${text.length} chars, hits: ${Object.keys(hits).length} players`);
      const topHits = Object.entries(hits).sort((a, b) => b[1] - a[1]).slice(0, 8);
      for (const [n, c] of topHits) console.log(`    ${n}: ${c}`);
      // Print 3 sample paragraphs that mention any of these players
      const paras = text.split(/\n+/).filter((p) => p.length > 60);
      let found = 0;
      for (const p of paras) {
        const lp = p.toLowerCase();
        const matchedPlayers = PLAYER_NAMES.filter((n) => lp.includes(n.toLowerCase()));
        if (matchedPlayers.length > 0 && found < 3) {
          console.log(`    sample (${matchedPlayers.join(",")}): ${p.slice(0, 200).replace(/\n/g, " ")}…`);
          found++;
        }
      }
    } catch (e) {
      console.log(`ERROR ${url}: ${(e as Error).message}`);
    }
  }
})();
