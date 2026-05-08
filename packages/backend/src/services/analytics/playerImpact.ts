import { PrismaClient } from "@prisma/client";

// Curated impact values (ELO points subtracted from team when this player is
// unavailable). Rough tiers:
//   Superstar / MVP tier:  60-80
//   All-NBA / All-Star:    35-50
//   High-impact starter:   15-25
//   Solid starter:          8-12
//
// Values are deliberately coarse — overfitting this list is worse than
// having a reasonable ballpark. Refine later with on/off-derived impact.
export const STAR_IMPACT: Array<{ name: string; impact: number }> = [
  // Superstars
  { name: "Nikola Jokic", impact: 80 },
  { name: "Shai Gilgeous-Alexander", impact: 75 },
  { name: "Luka Doncic", impact: 75 },
  { name: "Giannis Antetokounmpo", impact: 75 },
  { name: "Jayson Tatum", impact: 65 },
  { name: "Victor Wembanyama", impact: 65 },
  { name: "Anthony Edwards", impact: 60 },
  { name: "Joel Embiid", impact: 60 },
  { name: "LeBron James", impact: 55 },
  { name: "Stephen Curry", impact: 60 },
  { name: "Kevin Durant", impact: 55 },
  { name: "Donovan Mitchell", impact: 50 },
  { name: "Devin Booker", impact: 50 },
  { name: "Damian Lillard", impact: 45 },
  { name: "Jalen Brunson", impact: 50 },
  { name: "Anthony Davis", impact: 50 },
  { name: "Kawhi Leonard", impact: 45 },
  { name: "Paul George", impact: 40 },
  { name: "Jimmy Butler", impact: 40 },
  { name: "Ja Morant", impact: 45 },
  { name: "Tyrese Haliburton", impact: 45 },
  { name: "De'Aaron Fox", impact: 40 },
  { name: "Trae Young", impact: 40 },
  { name: "Zion Williamson", impact: 35 },
  { name: "Bam Adebayo", impact: 35 },
  { name: "Karl-Anthony Towns", impact: 40 },
  { name: "Domantas Sabonis", impact: 35 },
  { name: "Pascal Siakam", impact: 35 },
  { name: "Jaylen Brown", impact: 40 },
  { name: "Julius Randle", impact: 30 },
  { name: "Jrue Holiday", impact: 30 },
  { name: "Derrick White", impact: 25 },
  { name: "Rudy Gobert", impact: 30 },
  { name: "Chet Holmgren", impact: 35 },
  { name: "Jalen Williams", impact: 30 },
  { name: "Paolo Banchero", impact: 35 },
  { name: "Cade Cunningham", impact: 35 },
  { name: "Franz Wagner", impact: 25 },
  { name: "LaMelo Ball", impact: 30 },
  { name: "Kyrie Irving", impact: 45 },
  { name: "James Harden", impact: 35 },
  { name: "Brandon Ingram", impact: 25 },
  { name: "DeMar DeRozan", impact: 25 },
  { name: "Lauri Markkanen", impact: 30 },
  { name: "Jaren Jackson Jr.", impact: 30 },
  { name: "Mikal Bridges", impact: 20 },
  { name: "OG Anunoby", impact: 20 },
  { name: "Scottie Barnes", impact: 25 },
  { name: "Evan Mobley", impact: 25 },
  { name: "Darius Garland", impact: 20 },
];

export interface SeedImpactResult {
  matched: number;
  missing: string[];
  updated: number;
}

/**
 * Update Player.impactValue from the curated STAR_IMPACT list. Name match is
 * done case-insensitively on `firstName + " " + lastName`. Players not in the
 * list keep their existing impactValue (default 0 → replacement-level).
 */
export async function seedPlayerImpact(prisma: PrismaClient): Promise<SeedImpactResult> {
  const all = await prisma.player.findMany({
    select: { id: true, firstName: true, lastName: true },
  });
  const byName = new Map<string, string>();
  for (const p of all) {
    const key = `${p.firstName} ${p.lastName}`.trim().toLowerCase();
    byName.set(key, p.id);
  }

  let matched = 0;
  let updated = 0;
  const missing: string[] = [];
  for (const { name, impact } of STAR_IMPACT) {
    const id = byName.get(name.toLowerCase());
    if (!id) {
      missing.push(name);
      continue;
    }
    matched++;
    await prisma.player.update({ where: { id }, data: { impactValue: impact } });
    updated++;
  }
  return { matched, missing, updated };
}
