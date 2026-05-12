// Shared "schema not synced with code" predicates. Two distinct failure
// modes both result in /best-bets (and similar snapshot-backed routes)
// blowing up with confusing errors:
//
//   1. The MIGRATION never ran — the table doesn't exist in the DB.
//      Prisma surfaces this as P2021 ("Table does not exist in current
//      database") or, on raw queries, a Postgres "relation … does not
//      exist" string.
//
//   2. The Prisma CLIENT is stale — schema was extended with a new
//      model but `prisma generate` didn't run after, so the running
//      JS sees `prisma.<modelName>` as `undefined`. Accessing
//      `.findUnique` on undefined throws a JS TypeError:
//      "Cannot read properties of undefined (reading 'findUnique')".
//      This is the bug that caused the May 2026 user-reported
//      "Couldn't load best bets" error on production — Azure App
//      Service shipped a Prisma client that pre-dated the
//      DailyBestBetSnapshot model, so the snapshot read crashed
//      before the in-DB defensive path could fire.
//
// Both cases mean "schema not in sync, fall through to live compute
// and surface schemaMissing to the admin." Callers that want to
// distinguish (e.g., "should I attempt to write back into the
// snapshot?") should read the returned boolean and skip writes when
// true — same handling either way.

const PRISMA_MODEL_METHOD_NAMES = [
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "create",
  "createMany",
  "update",
  "updateMany",
  "upsert",
  "delete",
  "deleteMany",
  "count",
  "aggregate",
  "groupBy",
];

export function isMissingTableError(err: unknown): boolean {
  if (err == null) return false;
  const e = err as { code?: string; message?: string; name?: string };

  // Prisma's typed code (preferred — runtime says the table is gone).
  if (e.code === "P2021") return true;

  // Raw Postgres error string fallback for $queryRaw / older client
  // versions that don't map to P2021.
  const msg = (e.message ?? "").toLowerCase();
  if (msg.includes("does not exist") && msg.includes("relation")) return true;

  // Stale Prisma client: model accessor is undefined, so calling any
  // Prisma method on it produces a JS TypeError of the form
  // "Cannot read properties of undefined (reading '<method>')".
  // Match the message shape rather than the error type so we catch it
  // whether thrown as TypeError, generic Error, or wrapped by an
  // intermediate try/catch.
  if (
    e.name === "TypeError" ||
    msg.startsWith("cannot read properties of undefined")
  ) {
    for (const method of PRISMA_MODEL_METHOD_NAMES) {
      if (msg.includes(`reading '${method.toLowerCase()}'`)) return true;
    }
  }
  return false;
}
