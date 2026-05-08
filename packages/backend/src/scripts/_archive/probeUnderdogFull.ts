// Hit Underdog's API directly and inspect EVERY field — see which
// stat types they return, how many alts get filtered, and what we
// drop on the floor before mapping. Goal: figure out whether we're
// capturing the full breadth or unnecessarily narrow.
import dotenv from "dotenv";
dotenv.config({ override: true });

const URL = "https://api.underdogfantasy.com/beta/v6/over_under_lines";

(async () => {
  const res = await fetch(URL, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      Accept: "application/json",
      "client-type": "web",
      Origin: "https://underdogfantasy.com",
      Referer: "https://underdogfantasy.com/",
    },
  });
  if (!res.ok) {
    console.log(`HTTP ${res.status}`);
    process.exit(1);
  }
  const json = (await res.json()) as Record<string, unknown>;
  const lines = (json.over_under_lines ?? []) as Array<Record<string, unknown>>;
  const players = (json.players ?? []) as Array<Record<string, unknown>>;
  const playerById = new Map<string, Record<string, unknown>>();
  for (const p of players) {
    if (typeof p.id === "string") playerById.set(p.id, p);
  }
  // Filter to NBA only — Underdog returns all sports.
  const nbaLines = lines.filter((l) => {
    const ou = l.over_under as Record<string, unknown> | null | undefined;
    const aps = (ou?.appearance_stat as Record<string, unknown>) ?? null;
    const a = (l.over_under as Record<string, unknown>)?.appearance ?? null;
    const sport = ((aps?.sport_id as string) ?? "").toString();
    return sport.toUpperCase() === "NBA";
  });
  console.log(`Total raw lines: ${lines.length}`);
  console.log(`NBA lines: ${nbaLines.length}\n`);
  // Dump the FULL first line so we understand the actual structure
  if (lines.length > 0) {
    console.log("=== First line full structure ===");
    console.log(JSON.stringify(lines[0], null, 2).slice(0, 2500));
    console.log("\n=== First player record ===");
    if (players[0]) console.log(JSON.stringify(players[0], null, 2).slice(0, 1500));
  }
  process.exit(0);

  // What stat names exist?
  const statCounts = new Map<string, number>();
  for (const l of nbaLines) {
    const ou = l.over_under as Record<string, unknown>;
    const aps = (ou?.appearance_stat as Record<string, unknown>) ?? null;
    const stat = (aps?.display_stat as string) ?? (aps?.stat as string) ?? "?";
    statCounts.set(stat, (statCounts.get(stat) ?? 0) + 1);
  }
  console.log(`=== Stat names returned by Underdog (NBA only) ===`);
  for (const [s, n] of [...statCounts].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${s.padEnd(28)} ${n}`);
  }

  // Alt vs standard breakdown — Underdog flags alts via options field
  let standardCount = 0;
  let altCount = 0;
  let demonCount = 0;
  let goblinCount = 0;
  for (const l of nbaLines) {
    // The "options" array contains multiple entries when there are
    // multipliers/alts. Standard line has 2 options (over/under at
    // ~1× payout). "demon"/"goblin" variants have ≥3 options or
    // multipliers != 1.
    const opts = (l.options ?? []) as Array<Record<string, unknown>>;
    const hasAlt = opts.some((o) => {
      const m = (o.payout_multiplier as number) ?? 1;
      return m !== 1;
    });
    if (hasAlt) altCount++;
    else standardCount++;
    for (const o of opts) {
      const n = (o.choice_display as string) ?? "";
      if (n.toLowerCase().includes("demon")) demonCount++;
      if (n.toLowerCase().includes("goblin")) goblinCount++;
    }
  }
  console.log(`\n=== Alt vs standard ===`);
  console.log(`Standard lines (1× multiplier both sides): ${standardCount}`);
  console.log(`Lines with alt multipliers:                 ${altCount}`);
  console.log(`Demon variants:  ${demonCount}`);
  console.log(`Goblin variants: ${goblinCount}`);

  // Sample a player with multiple lines
  const playerLineCounts = new Map<string, number>();
  for (const l of nbaLines) {
    const ou = l.over_under as Record<string, unknown>;
    const a = (ou?.appearance as Record<string, unknown>) ?? null;
    const pid = (a?.player_id as string) ?? "?";
    playerLineCounts.set(pid, (playerLineCounts.get(pid) ?? 0) + 1);
  }
  const topPlayers = [...playerLineCounts].sort((a, b) => b[1] - a[1]).slice(0, 5);
  console.log(`\n=== Players with most lines ===`);
  for (const [pid, n] of topPlayers) {
    const p = playerById.get(pid);
    const name = p ? `${p.first_name} ${p.last_name}` : pid;
    console.log(`  ${(name as string).padEnd(25)} ${n} lines`);
  }
})();
