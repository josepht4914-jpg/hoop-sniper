import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

export type StoredBoard = { payload: unknown; source: string; computedAt: Date };
type Write = StoredBoard & { payload: object; pickCount: number; gameBetCount: number };

// An older generated client can lack this model even when Postgres has
// the table. Use the same connection and configured schema in both paths.
// Only fall back for a missing delegate or an unresolved model relation.
// Never retry a quota, permission, connection or arbitrary JS error here.
const direct = new WeakSet<PrismaClient>();
async function access<T>(db: PrismaClient, model: () => Promise<T>, sql: () => Promise<T>): Promise<T> {
  if (db.dailyBestBetSnapshot && !direct.has(db)) {
    try {
      return await model();
    } catch (err) {
      if ((err as { code?: string } | null)?.code !== "P2021") throw err;
    }
  }
  direct.add(db);
  return sql();
}

export function missingSnapshotTable(err: unknown): boolean {
  const e = err as { code?: string; meta?: { code?: string }; message?: string } | null;
  const code = e?.code === "P2010" ? e.meta?.code : e?.code;
  return code === "42P01" ||
    (!code && /relation "(?:[^"]+\.)?daily_best_bet_snapshots" does not exist/i.test(e?.message ?? ""));
}

export function readSnapshot(db: PrismaClient, slateDate: string) {
  return access<StoredBoard | null>(db, () => db.dailyBestBetSnapshot.findUnique({
    where: { slateDate }, select: { payload: true, source: true, computedAt: true },
  }), async () => {
    const rows = await db.$queryRaw<StoredBoard[]>`
      SELECT payload, source, computed_at AS "computedAt"
      FROM daily_best_bet_snapshots WHERE slate_date = ${slateDate} LIMIT 1`;
    return rows[0] ?? null;
  });
}

// First reader wins an insert. A refresh may only replace the exact
// provisional version it read, never a concurrent operator publication.
export function saveProvisional(db: PrismaClient, slateDate: string, data: Write, prior?: Date) {
  return access<number>(db, async () => {
    const write = prior
      ? await db.dailyBestBetSnapshot.updateMany({
          where: { slateDate, source: "route-fallback", computedAt: prior }, data,
        })
      : await db.dailyBestBetSnapshot.createMany({ data: [{ slateDate, ...data }], skipDuplicates: true });
    return write.count;
  }, () => prior
    ? db.$executeRaw`
        UPDATE daily_best_bet_snapshots SET payload = ${JSON.stringify(data.payload)}::jsonb,
          computed_at = ${data.computedAt.toISOString()}::timestamp,
          pick_count = ${data.pickCount}, game_bet_count = ${data.gameBetCount}
        WHERE slate_date = ${slateDate} AND source = 'route-fallback'
          AND computed_at = ${prior.toISOString()}::timestamp`
    : db.$executeRaw`
        INSERT INTO daily_best_bet_snapshots
          (id, slate_date, payload, source, computed_at, pick_count, game_bet_count)
        VALUES (${randomUUID()}, ${slateDate}, ${JSON.stringify(data.payload)}::jsonb,
          ${data.source}, ${data.computedAt.toISOString()}::timestamp, ${data.pickCount}, ${data.gameBetCount})
        ON CONFLICT (slate_date) DO NOTHING`);
}

export function publishSnapshot(db: PrismaClient, slateDate: string, data: Write) {
  return access<void>(db, async () => {
    await db.dailyBestBetSnapshot.upsert({
      where: { slateDate }, update: data, create: { slateDate, ...data },
    });
  }, async () => {
    await db.$executeRaw`
      INSERT INTO daily_best_bet_snapshots
        (id, slate_date, payload, source, computed_at, pick_count, game_bet_count)
      VALUES (${randomUUID()}, ${slateDate}, ${JSON.stringify(data.payload)}::jsonb,
        ${data.source}, ${data.computedAt.toISOString()}::timestamp, ${data.pickCount}, ${data.gameBetCount})
      ON CONFLICT (slate_date) DO UPDATE SET payload = EXCLUDED.payload, source = EXCLUDED.source,
        computed_at = EXCLUDED.computed_at, pick_count = EXCLUDED.pick_count,
        game_bet_count = EXCLUDED.game_bet_count`;
  });
}
