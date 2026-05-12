// Shared "is this a missing-table error?" predicate. Originally an
// admin.ts-local helper; promoted to a shared util once a second
// caller (bestBetsSnapshot.ts) needed the same defensive pattern.
//
// Matches both Prisma's typed code P2021 (preferred — Prisma surfaces
// this for "Table does not exist in current database") AND the raw
// Postgres error string ("relation … does not exist") in case a query
// path bypasses Prisma's error mapping (e.g. $queryRaw, or older
// Prisma versions that wrap the error differently).

export function isMissingTableError(err: unknown): boolean {
  if (err == null) return false;
  const e = err as { code?: string; message?: string };
  if (e.code === "P2021") return true;
  const msg = (e.message ?? "").toLowerCase();
  return msg.includes("does not exist") && msg.includes("relation");
}
