#!/usr/bin/env bash
#
# Neon → Azure Postgres Flexible Server data migration.
#
# Usage:
#   export NEON_DATABASE_URL='postgresql://...neon.tech/...'
#   export AZURE_DATABASE_URL='postgresql://...postgres.database.azure.com/...?sslmode=require'
#   bash migrate.sh
#
# What this does:
#   1. Tests connectivity to BOTH databases.
#   2. Snapshots row counts per public table on Neon (baseline).
#   3. Truncates all data tables on Azure (idempotent re-run support).
#   4. pg_dump --data-only --disable-triggers from Neon → psql on Azure.
#   5. Re-counts rows on Azure.
#   6. Diffs the two and prints PASS/FAIL per table; halts on any FAIL.
#
# Safety:
#   - Read-only against Neon (pg_dump only).
#   - Truncates Azure ONLY. Schema must already exist (run `prisma db push`
#     against Azure first per RUNBOOK.md Phase 2).
#   - Idempotent: safe to re-run if Phase 3 fails midway.
#
set -euo pipefail

# ─────────── env validation ───────────
if [[ -z "${NEON_DATABASE_URL:-}" ]]; then
  echo "ERROR: NEON_DATABASE_URL is not set" >&2
  exit 1
fi
if [[ -z "${AZURE_DATABASE_URL:-}" ]]; then
  echo "ERROR: AZURE_DATABASE_URL is not set" >&2
  exit 1
fi

# ─────────── helpers ───────────
log() { echo "[migrate] $*"; }
fail() { echo "[migrate] FAIL: $*" >&2; exit 1; }

# Run psql against an arbitrary URL. -t = tuples-only (no header).
# -A = unaligned (one value per line, no padding).
psql_run() {
  local url="$1"
  local sql="$2"
  PGPASSWORD="" psql "$url" -t -A -c "$sql"
}

# ─────────── connectivity check ───────────
log "Testing connectivity..."
NEON_PG_VER=$(psql_run "$NEON_DATABASE_URL" "SELECT version();" | head -1) \
  || fail "Cannot connect to Neon. Check NEON_DATABASE_URL."
AZURE_PG_VER=$(psql_run "$AZURE_DATABASE_URL" "SELECT version();" | head -1) \
  || fail "Cannot connect to Azure. Check AZURE_DATABASE_URL + firewall rules."
log "Neon:  ${NEON_PG_VER:0:60}..."
log "Azure: ${AZURE_PG_VER:0:60}..."

# ─────────── enumerate tables ───────────
log "Enumerating tables on Neon (public schema)..."
TABLES=$(psql_run "$NEON_DATABASE_URL" \
  "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename;")

if [[ -z "$TABLES" ]]; then
  fail "No tables found on Neon. Sanity check connection string + schema."
fi

NUM_TABLES=$(echo "$TABLES" | wc -l | tr -d ' ')
log "Found $NUM_TABLES tables to migrate."

# ─────────── verify Azure schema matches ───────────
AZURE_TABLES=$(psql_run "$AZURE_DATABASE_URL" \
  "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename;")
NUM_AZURE=$(echo "$AZURE_TABLES" | grep -c . || true)
if [[ "$NUM_AZURE" != "$NUM_TABLES" ]]; then
  log "WARNING: Neon has $NUM_TABLES tables; Azure has $NUM_AZURE."
  log "If this is your first run, did you complete RUNBOOK Phase 2 (prisma db push)?"
  read -rp "Continue anyway? [y/N] " yn
  [[ "$yn" =~ ^[Yy]$ ]] || fail "User aborted."
fi

# ─────────── snapshot Neon row counts ───────────
log "Snapshotting Neon row counts..."
declare -A NEON_COUNTS
for tbl in $TABLES; do
  count=$(psql_run "$NEON_DATABASE_URL" "SELECT count(*) FROM \"$tbl\";")
  NEON_COUNTS["$tbl"]="$count"
done

TOTAL_NEON_ROWS=0
for tbl in "${!NEON_COUNTS[@]}"; do
  TOTAL_NEON_ROWS=$((TOTAL_NEON_ROWS + NEON_COUNTS["$tbl"]))
done
log "Total Neon rows across $NUM_TABLES tables: $TOTAL_NEON_ROWS"

# ─────────── truncate Azure (idempotent re-run support) ───────────
log "Truncating Azure tables (CASCADE) — idempotent reload..."
# Build a single TRUNCATE statement so FK constraints don't bite us.
TRUNCATE_LIST=$(echo "$TABLES" | awk '{printf "\"%s\",", $0}' | sed 's/,$//')
psql_run "$AZURE_DATABASE_URL" "TRUNCATE TABLE $TRUNCATE_LIST RESTART IDENTITY CASCADE;" \
  > /dev/null \
  || fail "Truncate failed on Azure."
log "All Azure tables truncated."

# ─────────── data dump → restore ───────────
log "Streaming data Neon → Azure (pg_dump | psql)..."
log "This is the long step — expect 5-25 min depending on data volume."

# pg_dump options:
#   --data-only         schema is already there
#   --disable-triggers  bypass FK + check constraints during bulk load
#   --no-owner          don't try to reassign ownership to Neon's role
#   --no-privileges     don't try to GRANT to Neon's role
#   -Fp                 plain SQL (streamable; copy-from-stdin friendly)
#   --quote-all-ids     defensive against pg keyword collisions in our schema
START=$(date +%s)
pg_dump "$NEON_DATABASE_URL" \
  --data-only \
  --disable-triggers \
  --no-owner \
  --no-privileges \
  --quote-all-identifiers \
  -Fp \
  | psql "$AZURE_DATABASE_URL" --quiet --single-transaction --set ON_ERROR_STOP=on \
  || fail "pg_dump | psql pipeline failed. See output above for the failing statement."
END=$(date +%s)
DURATION=$((END - START))
log "Data restore complete in ${DURATION}s."

# ─────────── verify Azure row counts match ───────────
log "Verifying row counts..."
declare -A AZURE_COUNTS
FAILED=0
for tbl in $TABLES; do
  azure_count=$(psql_run "$AZURE_DATABASE_URL" "SELECT count(*) FROM \"$tbl\";")
  AZURE_COUNTS["$tbl"]="$azure_count"
  neon_count="${NEON_COUNTS[$tbl]}"
  if [[ "$azure_count" == "$neon_count" ]]; then
    printf "  PASS  %-40s neon=%-12s azure=%-12s\n" "$tbl" "$neon_count" "$azure_count"
  else
    printf "  FAIL  %-40s neon=%-12s azure=%-12s\n" "$tbl" "$neon_count" "$azure_count"
    FAILED=$((FAILED + 1))
  fi
done

TOTAL_AZURE_ROWS=0
for tbl in "${!AZURE_COUNTS[@]}"; do
  TOTAL_AZURE_ROWS=$((TOTAL_AZURE_ROWS + AZURE_COUNTS["$tbl"]))
done

echo ""
log "Total Neon  rows: $TOTAL_NEON_ROWS"
log "Total Azure rows: $TOTAL_AZURE_ROWS"

if [[ $FAILED -gt 0 ]]; then
  fail "$FAILED tables have mismatched row counts. Investigate before cutover."
fi

# ─────────── reset sequences (Postgres serial sequences) ───────────
log "Resetting sequences on Azure to max(id)+1..."
# Find every sequence in public schema and bump it past the highest
# value in its owning column. Required because pg_dump --data-only
# does not advance sequences; without this, the next INSERT could
# collide on a primary key.
SEQ_RESET_SQL=$(cat <<'SQL'
DO $$
DECLARE
  r RECORD;
  max_val BIGINT;
BEGIN
  FOR r IN
    SELECT
      s.sequence_schema,
      s.sequence_name,
      d.refobjid::regclass AS table_name,
      a.attname AS column_name
    FROM information_schema.sequences s
    JOIN pg_depend d ON d.objid = (s.sequence_schema || '.' || s.sequence_name)::regclass
    JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
    WHERE s.sequence_schema = 'public'
      AND d.deptype = 'a'
  LOOP
    EXECUTE format('SELECT COALESCE(MAX(%I), 0) FROM %s', r.column_name, r.table_name) INTO max_val;
    EXECUTE format('SELECT setval(%L, GREATEST(%s, 1))', r.sequence_schema || '.' || r.sequence_name, max_val);
  END LOOP;
END$$;
SQL
)
psql "$AZURE_DATABASE_URL" -c "$SEQ_RESET_SQL" --quiet \
  || log "WARNING: sequence reset emitted errors. Probably benign if your schema uses cuid()/uuid() PKs (PropEdge does), but check."

# ─────────── done ───────────
echo ""
log "✓ Migration complete. $TOTAL_NEON_ROWS rows transferred across $NUM_TABLES tables in ${DURATION}s."
log ""
log "Next: RUNBOOK.md Phase 4 — flip DATABASE_URL on App Service."
