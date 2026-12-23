import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { priorFinals } from "../services/analytics/scoreEligibility";
import prisma from "../db";

export const isoDate = z.union([z.string().date(), z.string().datetime({ offset: true })]);
export const lineupDates = z.object({ from: isoDate.optional(), to: isoDate.optional() })
  .refine(p => !p.from || !p.to || Date.parse(p.from) <= Date.parse(p.to));

// 'contains' is a coarse prefilter only. The analytics layer rechecks exact IDs.
// Query the entire game so pre-trade and away bench stints stay in the sample.
export async function loadLineups(ids: string[], dateFilter: Prisma.GameWhereInput) {
  const cap = 25_000;
  const rows = await prisma.lineupSnapshot.findMany({
    where: { game: {
      ...priorFinals(new Date()),
      AND: [dateFilter, ...ids.map(id => ({ lineupSnapshots: { some: { OR: [
        { homePlayers: { contains: id } }, { awayPlayers: { contains: id } },
      ] } } }))],
    } },
    select: { gameId: true, homePlayers: true, awayPlayers: true, homePoints: true, awayPoints: true },
    orderBy: [{ game: { date: "desc" } }, { gameId: "asc" }, { id: "asc" }],
    take: cap + 1,
  });
  // Avoid counting a partial game at the boundary.
  return rows.length <= cap ? rows : rows.filter(row => row.gameId !== rows[cap].gameId);
}
