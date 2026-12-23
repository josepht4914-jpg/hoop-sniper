import type { Prisma } from "@prisma/client";
import prisma from "../../db";

// Ingestion writes scores only for a final. Older rows may contain tied
// placeholders. The Game table has no separate provider status field.
export function hasDecidedScore(game: {homeScore: number | null; awayScore: number | null}) {
  const {homeScore, awayScore} = game;
  return homeScore != null && awayScore != null && homeScore > 0 && awayScore > 0 &&
    Number.isSafeInteger(homeScore) && Number.isSafeInteger(awayScore) && homeScore !== awayScore;
}

export function priorFinals(cutoff: Date): Prisma.GameWhereInput {
  return {
    date: { lt: cutoff }, homeScore: { gt: 0 }, awayScore: { gt: 0 },
    NOT: { homeScore: { equals: prisma.game.fields.awayScore } },
  };
}
