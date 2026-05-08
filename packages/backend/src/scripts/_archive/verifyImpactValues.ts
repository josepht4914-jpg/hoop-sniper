import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const p = new PrismaClient({ log: ["error"] });
  const targets = [
    "Cunningham", "Ingram", "Quickley", "Hepburn",
    "Dort", "Anunoby", "Bridges", // defensive specialists
    "Jokić", "Jokic", "Tatum", "Gilgeous-Alexander",
    "Wagner", "Jaden McDaniels", "Holiday",
  ];
  console.log("Player impactValue (post-BPM refresh):");
  for (const last of targets) {
    const players = await p.player.findMany({
      where: { lastName: { contains: last, mode: "insensitive" } },
      select: { firstName: true, lastName: true, impactValue: true },
      orderBy: { impactValue: "desc" },
      take: 3,
    });
    for (const pp of players) {
      console.log(`  ${pp.firstName.padEnd(15)} ${pp.lastName.padEnd(20)} ${pp.impactValue}`);
    }
  }
  // Top-30 across the league
  const top = await p.player.findMany({
    where: { impactValue: { gt: 0 } },
    select: { firstName: true, lastName: true, impactValue: true },
    orderBy: { impactValue: "desc" },
    take: 30,
  });
  console.log("\nLeague top-30 by impactValue:");
  for (const t of top) {
    console.log(`  ${t.firstName} ${t.lastName}: ${t.impactValue}`);
  }
  // Distribution
  const buckets = {
    star: await p.player.count({ where: { impactValue: { gte: 50 } } }),
    starter: await p.player.count({ where: { impactValue: { gte: 30, lt: 50 } } }),
    rotation: await p.player.count({ where: { impactValue: { gte: 15, lt: 30 } } }),
    bench: await p.player.count({ where: { impactValue: { gte: 1, lt: 15 } } }),
    unrated: await p.player.count({ where: { impactValue: 0 } }),
  };
  console.log(`\nDistribution: star ${buckets.star} | starter ${buckets.starter} | rotation ${buckets.rotation} | bench ${buckets.bench} | unrated ${buckets.unrated}`);
  await p.$disconnect();
})();
