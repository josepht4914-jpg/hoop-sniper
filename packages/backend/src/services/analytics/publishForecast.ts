import type { Prisma, PrismaClient } from "@prisma/client";

type Writer = (tx: Prisma.TransactionClient) => Promise<void>;

// Compute outside the transaction. A skipped preview, aborted request or
// failed optimistic write must never become a training observation.
export function forecastPublication(prisma: PrismaClient, gameId: string, tip: number, signal?: AbortSignal) {
  let snapshots: Writer | undefined;
  return {
    stage(write: Writer) { snapshots = write; },
    async save<T>(publish: (tx: Prisma.TransactionClient) => Promise<T | null>): Promise<T | null> {
      signal?.throwIfAborted();
      if (Date.now() >= tip) return null;
      const write = snapshots;
      if (!write) return publish(prisma);
      return prisma.$transaction(async tx => {
        const current = await tx.game.findUnique({
          where: { id: gameId }, select: { date: true, homeScore: true, awayScore: true },
        });
        if (!current || +current.date !== tip || current.homeScore != null ||
            current.awayScore != null || Date.now() >= tip) return null;
        signal?.throwIfAborted();
        const result = await publish(tx);
        if (result == null) return null;
        await write(tx);
        signal?.throwIfAborted();
        if (Date.now() >= tip) throw Object.assign(new Error("Forecast reached tip during save"), { statusCode: 409 });
        return result;
      }, { timeout: 10_000 });
    },
  };
}
