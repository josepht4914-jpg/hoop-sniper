import { PrismaClient } from "@prisma/client";

async function main() {
  const prisma = new PrismaClient({ log: ["error"] });
  const players = await prisma.player.findMany({
    where: {
      OR: [
        { lastName: { contains: "Edwards" } },
        { lastName: { contains: "DiVincenzo" } },
        { lastName: { contains: "Murray" } },
      ],
    },
    select: { firstName: true, lastName: true, impactValue: true },
  });
  for (const p of players) {
    console.log(`${p.firstName} ${p.lastName}: impact=${p.impactValue}`);
  }
  await prisma.$disconnect();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
