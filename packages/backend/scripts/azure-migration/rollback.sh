#!/usr/bin/env bash
#
# Emergency rollback: flip DATABASE_URL on the Azure App Service back
# to Neon and restart. Use ONLY after Phase 4 cutover if production
# breaks.
#
# Usage:
#   export APP_NAME='<your-app-service-name>'
#   export RESOURCE_GROUP='<your-rg>'
#   export NEON_DATABASE_URL='<the-url-you-saved-in-phase-4>'
#   bash rollback.sh
#
set -euo pipefail

[[ -z "${APP_NAME:-}" ]] && { echo "ERROR: APP_NAME not set" >&2; exit 1; }
[[ -z "${RESOURCE_GROUP:-}" ]] && { echo "ERROR: RESOURCE_GROUP not set" >&2; exit 1; }
[[ -z "${NEON_DATABASE_URL:-}" ]] && { echo "ERROR: NEON_DATABASE_URL not set" >&2; exit 1; }

echo "[rollback] Flipping DATABASE_URL back to Neon on $APP_NAME..."
az webapp config appsettings set \
  --name "$APP_NAME" \
  --resource-group "$RESOURCE_GROUP" \
  --settings DATABASE_URL="$NEON_DATABASE_URL" \
  > /dev/null

echo "[rollback] Restarting $APP_NAME..."
az webapp restart --name "$APP_NAME" --resource-group "$RESOURCE_GROUP"

echo "[rollback] Done. Production is back on Neon. Wait ~10s, then smoke-test:"
echo "  curl https://${APP_NAME}.azurewebsites.net/api/health"
echo "  curl https://${APP_NAME}.azurewebsites.net/api/elo | head"
echo ""
echo "Azure DB is still around for debugging. Once you fix the issue,"
echo "re-run Phase 4 to cut back to Azure."
