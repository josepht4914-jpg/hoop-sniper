import dotenv from "dotenv";
dotenv.config({ override: true });
import { PrismaClient } from "@prisma/client";

(async () => {
  const prisma = new PrismaClient({ log: ["error"] });
  const r = await prisma.expertPick.deleteMany({});
  console.log(`Deleted ${r.count} expert picks`);
  await prisma.$disconnect();
})();
