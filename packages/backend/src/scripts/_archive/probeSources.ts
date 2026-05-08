// Quick check: which candidate URLs actually contain NBA player picks
// once HTML-stripped, and which are JS-rendered shells we can't read.
import dotenv from "dotenv";
dotenv.config({ override: true });

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/121.0";

const URLS = [
  "https://www.dimers.com/best-bets/nba",
  "https://www.thelines.com/nba/",
  "https://www.thelines.com/nba/picks/",
  "https://www.vegasinsider.com/nba/picks/",
  "https://www.oddsshark.com/nba/computer-picks",
  "https://www.cbssports.com/nba/news/",
  "https://www.sbnation.com/nba",
  "https://www.pickdawgz.com/nba-picks",
  "https://www.pickswise.com/nba/",
  "https://www.actionnetwork.com/nba/articles",
  "https://www.bookies.com/picks/nba",
  "https://sportsbookwire.usatoday.com/category/sport/basketball/nba/",
];

const PLAYERS = [
  "Tatum", "Brown", "Maxey", "Pritchard", "Embiid", "Jokic", "Jokić",
  "Murray", "Edwards", "Randle", "Anunoby", "Towns", "Reid", "Dosunmu",
  "McDaniels", "George", "Oubre", "Edgecombe", "Drummond", "White",
];

function stripHtml(html: string): string {
  let t = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|br)\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"');
  return t.replace(/[ \t]+/g, " ").replace(/\n+/g, "\n").trim();
}

(async () => {
  for (const url of URLS) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA } });
      if (!res.ok) {
        console.log(`${res.status.toString().padEnd(4)} ${url}`);
        continue;
      }
      const html = await res.text();
      const text = stripHtml(html);
      const lower = text.toLowerCase();
      let hits = 0;
      const matched: string[] = [];
      for (const p of PLAYERS) {
        const re = new RegExp(`\\b${p.toLowerCase()}\\b`, "g");
        const m = lower.match(re);
        if (m && m.length > 0) {
          hits += m.length;
          matched.push(`${p}(${m.length})`);
        }
      }
      // Look for typical pick markers — "over", "under", line numbers, etc.
      const overUnder = (lower.match(/\b(over|under)\s+\d/g) || []).length;
      console.log(
        `${res.status} size=${(text.length / 1024).toFixed(0)}KB players=${hits} overUnder=${overUnder}  ${url}`,
      );
      if (matched.length > 0) {
        console.log(`     ${matched.slice(0, 6).join(" ")}`);
      }
    } catch (e) {
      console.log(`ERR  ${url} :: ${(e as Error).message}`);
    }
  }
})();
