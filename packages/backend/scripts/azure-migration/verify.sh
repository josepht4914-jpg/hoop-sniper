#!/usr/bin/env bash
#
# Standalone verification: compare row counts table-by-table between
# Neon and Azure. Read-only. Run this anytime AFTER migrate.sh
# completes (or any time you want to re-confirm Neon and Azure are
# still in sync — useful during the 7-day overlap window before
# decommissioning Neon).
#
# Usage:
#   export NEON_DATABASE_URL='...'
#   export AZURE_DATABASE_URL='...'
#   bash verify.sh
#
set -euo pipefail

[[ -z "${NEON_DATABASE_URL:-}" ]] && { echo "ERROR: NEON_DATABASE_URL not set" >&2; exit 1; }
[[ -z "${AZURE_DATABASE_URL:-}" ]] && { echo "ERROR: AZURE_DATABASE_URL not set" >&2; exit 1; }

psql_run() { psql "$1" -t -A -c "$2"; }

TABLES=$(psql_run "$NEON_DATABASE_URL" \
  "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename;")

FAIL=0
PASS=0
TOTAL_NEON=0
TOTAL_AZURE=0

printf "%-40s %-12s %-12s %-10s\n" "TABLE" "NEON" "AZURE" "DELTA"
printf "%-40s %-12s %-12s %-10s\n" "-----" "----" "-----" "-----"

for tbl in $TABLES; do
  n=$(psql_run "$NEON_DATABASE_URL" "SELECT count(*) FROM \"$tbl\";")
  a=$(psql_run "$AZURE_DATABASE_URL" "SELECT count(*) FROM \"$tbl\";")
  delta=$((a - n))
  TOTAL_NEON=$((TOTAL_NEON + n))
  TOTAL_AZURE=$((TOTAL_AZURE + a))
  if [[ "$n" == "$a" ]]; then
    printf "  ✓  %-37s %-12s %-12s %-10s\n" "$tbl" "$n" "$a" "0"
    PASS=$((PASS + 1))
  else
    printf "  ✗  %-37s %-12s %-12s %+10d\n" "$tbl" "$n" "$a" "$delta"
    FAIL=$((FAIL + 1))
  fi
done

echo ""
echo "Pass: $PASS  Fail: $FAIL"
echo "Total Neon : $TOTAL_NEON"
echo "Total Azure: $TOTAL_AZURE"

# After cutover, Azure is expected to be AHEAD of Neon (writes are
# going there, not Neon). So a small positive delta on append-only
# tables (player_game_log, eloHistory, matchupAnalysis) is normal.
# If delta is NEGATIVE on any table, that's a red flag — Azure is
# missing data.

NEGATIVE=0
for tbl in $TABLES; do
  n=$(psql_run "$NEON_DATABASE_URL" "SELECT count(*) FROM \"$tbl\";")
  a=$(psql_run "$AZURE_DATABASE_URL" "SELECT count(*) FROM \"$tbl\";")
  if [[ "$a" -lt "$n" ]]; then
    NEGATIVE=$((NEGATIVE + 1))
  fi
done

if [[ $NEGATIVE -gt 0 ]]; then
  echo ""
  echo "⚠  $NEGATIVE table(s) have FEWER rows on Azure than Neon."
  echo "   Pre-cutover: this means migrate.sh hasn't run or failed."
  echo "   Post-cutover: this means data was lost. Investigate immediately."
  exit 1
fi

if [[ $FAIL -gt 0 ]]; then
  echo ""
  echo "ℹ  Azure is AHEAD of Neon on $FAIL append-only tables — expected post-cutover."
fi
