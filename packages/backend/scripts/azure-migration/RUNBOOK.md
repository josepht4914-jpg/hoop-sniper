# Neon → Azure Postgres Flexible Server migration runbook

End-to-end migration of PropEdge's database from Neon (AWS, currently
hibernating after 5 min idle and causing the "signal timed out" symptom
on `/api/elo`) to Azure Database for PostgreSQL Flexible Server in the
same region as the App Service backend.

The migration is broken into seven phases. Phases 1–3 are reversible
(zero risk to production). Phase 4 is the cutover; rollback is a
single env-var change. Phases 5–7 are verification + decommission.

> **Important:** I (Claude) prepared this runbook + scripts. The
> commands themselves require your Azure subscription credentials and
> Neon DB password — you have to execute them. I'll be available to
> debug each step.

---

## Phase 0 — Prerequisites & decisions

**Tier**: I recommend **Burstable B2s** (2 vCPU / 4 GB / 32 GB storage,
~$25/mo). Drop to **B1ms** ($13/mo) if you want to optimize cost; bump
to **D2s** ($110/mo) for burst headroom on launch day. The migration
script doesn't care which tier; you can change tier later in the portal.

**Region**: Must match your existing App Service region. Confirm via:

```bash
az webapp show --name <YOUR-APP-NAME> --resource-group <YOUR-RG> --query location
```

If you don't have Azure CLI locally, run this in **Azure Cloud Shell**
(top-right icon in portal — has `az` pre-authenticated).

**Postgres version**: 16 (matches the docker-compose local).

**Backup retention**: 7 days (default) is fine for now. Bump to 35 in
the portal post-launch if compliance requires.

**Network**: Public access with firewall rules is simpler. VNet
integration is more secure but requires App Service VNet integration
setup. Start with public + firewall; tighten later.

---

## Phase 1 — Provision Azure DB (5 min, reversible)

Run in **Azure Cloud Shell** (browser shell — easiest path on Windows
since your local Docker is currently down):

```bash
# Set these once
RG=<YOUR-RESOURCE-GROUP>            # same RG as your App Service
LOCATION=<YOUR-REGION>              # e.g. eastus, westus2
SERVER=propedge-db                  # globally unique within Azure
ADMIN_USER=propedge_admin
ADMIN_PASSWORD='<GENERATE-STRONG-PASSWORD>'  # save this — you'll need it
DBNAME=propedge

# Create the server
az postgres flexible-server create \
  --name "$SERVER" \
  --resource-group "$RG" \
  --location "$LOCATION" \
  --admin-user "$ADMIN_USER" \
  --admin-password "$ADMIN_PASSWORD" \
  --sku-name Standard_B2s \
  --tier Burstable \
  --storage-size 32 \
  --version 16 \
  --public-access 0.0.0.0 \
  --yes

# Add the database
az postgres flexible-server db create \
  --resource-group "$RG" \
  --server-name "$SERVER" \
  --database-name "$DBNAME"

# Allow your App Service outbound IPs to reach the DB.
# (Quickest: allow all Azure services. Tighter: list outbound IPs.)
az postgres flexible-server firewall-rule create \
  --resource-group "$RG" \
  --name "$SERVER" \
  --rule-name allow-azure-services \
  --start-ip-address 0.0.0.0 \
  --end-ip-address 0.0.0.0

# Allow YOUR current public IP so you can run psql/pg_dump locally.
MY_IP=$(curl -s ifconfig.me)
az postgres flexible-server firewall-rule create \
  --resource-group "$RG" \
  --name "$SERVER" \
  --rule-name allow-my-laptop \
  --start-ip-address "$MY_IP" \
  --end-ip-address "$MY_IP"

# Echo the connection string for later use
echo "AZURE_DATABASE_URL=postgresql://${ADMIN_USER}:${ADMIN_PASSWORD}@${SERVER}.postgres.database.azure.com:5432/${DBNAME}?sslmode=require"
```

Copy the printed `AZURE_DATABASE_URL` somewhere safe — you'll use it
in every later phase.

**Rollback at this phase**: `az postgres flexible-server delete --resource-group $RG --name $SERVER --yes`. Your existing Neon DB is untouched.

---

## Phase 2 — Create schema on Azure (2 min, reversible)

This step creates the empty schema (all 30+ tables, indexes, FK
constraints) on the Azure DB. Runs your existing Prisma schema. Does
NOT touch data on Neon.

```bash
# From your laptop (NOT Cloud Shell — needs your local Prisma client)
cd <PATH-TO-LFG>/packages/backend

# Point Prisma at Azure for this one command
DATABASE_URL='<paste AZURE_DATABASE_URL from Phase 1>' npx prisma db push --skip-generate --accept-data-loss
```

`--accept-data-loss` is safe here because the Azure DB is empty.

Verify schema landed by counting tables:

```bash
DATABASE_URL='<AZURE_DATABASE_URL>' npx prisma studio
# OR
psql '<AZURE_DATABASE_URL>' -c "\dt" | tail -5
```

Expected: ~30 tables.

**Rollback**: drop the database (`DROP DATABASE propedge;`) and recreate
empty. Or delete the Azure server entirely.

---

## Phase 3 — Migrate data Neon → Azure (10–30 min, reversible)

Use the migration script. It runs `pg_dump` against Neon and pipes
into `psql` against Azure, with row-count verification per table.

**Run from Azure Cloud Shell** (not your laptop) — pg_dump is
pre-installed, network is fast (Cloud Shell sits in Azure), and you
sidestep Windows pg client install.

```bash
# In Cloud Shell:
git clone https://github.com/<YOUR-GITHUB>/lfg.git
cd lfg/packages/backend/scripts/azure-migration

export NEON_DATABASE_URL='<paste your current production Neon URL>'
export AZURE_DATABASE_URL='<from Phase 1>'

bash migrate.sh
```

The script:
1. Tests connectivity to both DBs
2. Counts rows per table on Neon (baseline)
3. Pipes `pg_dump --data-only --disable-triggers` → `psql` (Azure)
4. Counts rows per table on Azure (post-migration)
5. Diffs the two counts and prints PASS/FAIL per table

If any table shows FAIL, the script halts. You can re-run safely (it's
idempotent because the script truncates tables on Azure before reload).

**Expected runtime**: 5–25 min depending on data volume. Your DB is
probably <500 MB so 10 min is typical.

**Neon stays untouched** during this phase — pg_dump is read-only.

**Rollback**: nothing to roll back yet. Production still points at Neon.

---

## Phase 4 — Cutover (30 sec, reversible via env-var revert)

This is the only phase where production behavior changes. Update the
`DATABASE_URL` env var on the Azure App Service, then restart.

```bash
# Cloud Shell or local with az CLI authed:
APP_NAME=<YOUR-APP-SERVICE-NAME>
RG=<YOUR-RG>

# Save the current Neon URL so you can roll back
NEON_URL=$(az webapp config appsettings list \
  --name "$APP_NAME" \
  --resource-group "$RG" \
  --query "[?name=='DATABASE_URL'].value | [0]" \
  --output tsv)
echo "Saved Neon URL (for rollback): $NEON_URL"

# Switch to Azure
az webapp config appsettings set \
  --name "$APP_NAME" \
  --resource-group "$RG" \
  --settings DATABASE_URL='<AZURE_DATABASE_URL>'

# App Service auto-restarts on appsettings change, but force it just in case
az webapp restart --name "$APP_NAME" --resource-group "$RG"
```

**Immediately after restart, smoke-test:**

```bash
curl https://<YOUR-APP>.azurewebsites.net/api/health
curl https://<YOUR-APP>.azurewebsites.net/api/elo | head -200
curl https://<YOUR-APP>.azurewebsites.net/api/games/upcoming | head -200
```

All three should return 200 with valid JSON.

### If anything breaks — instant rollback (10 sec)

```bash
az webapp config appsettings set \
  --name "$APP_NAME" \
  --resource-group "$RG" \
  --settings DATABASE_URL="$NEON_URL"
az webapp restart --name "$APP_NAME" --resource-group "$RG"
```

You're back on Neon. The Azure DB stays around for debugging.

---

## Phase 5 — Verification (15 min, must not skip)

Spot-check that data writes are flowing AND that read paths are
functional. Open the production frontend and:

- [ ] `/elo` page loads — full ladder visible, no "signal timed out"
- [ ] Click into a team — ELO history page renders
- [ ] `/upcoming` page loads with games
- [ ] Click into a game — matchup analysis shows projections
- [ ] `/best-bets` shows tonight's picks
- [ ] Sign in with a test user — Clerk auth works end-to-end
- [ ] Trigger a write path (mark a feedback / submit a pick) — verify
      it persists by re-loading the page

Pull recent App Service logs:

```bash
az webapp log tail --name "$APP_NAME" --resource-group "$RG"
```

Watch for: P1001, P1008, P2024 errors. None should fire on Azure
because the DB doesn't suspend.

Compare query latency vs pre-cutover (Application Insights → "Average
response time"). Expect a 50–150ms drop on most endpoints because the
DB is now in the same region as the app.

---

## Phase 6 — Update local + CI configs (5 min)

After production cutover succeeds:

1. **Local dev `.env`**: continue pointing at local docker postgres
   (`localhost:5433`). No change needed — Azure is production-only.
2. **`.env.example`** — already updated by this PR to show both Azure
   format + local docker format as alternatives.
3. **GitHub Actions / CI** (if any uses `DATABASE_URL`): use the new
   Azure URL and add Azure firewall rules for GitHub Actions IPs, OR
   keep CI on a separate test DB.

---

## Phase 7 — Decommission Neon (1 week later)

**Wait at least 7 days** before deleting the Neon project — gives you
a recovery window if a corner-case bug shows up.

Once you're confident:

1. Neon dashboard → Project → Settings → Delete project
2. Cancel the Neon billing subscription if applicable

Save a final pg_dump locally before deletion as cold-storage backup.

---

## Common issues + fixes

### `pg_dump: error: connection to server ... failed: SSL error`
Your Neon URL doesn't include `sslmode=require`. Either add it, or use
`PGSSLMODE=require pg_dump ...`.

### `psql: error: server certificate failed verification`
Cloud Shell trusts Azure certs by default. If running locally, set
`PGSSLMODE=require` (not `verify-full`) for the migration only.

### `permission denied for schema public`
On newer Postgres (≥15), you must explicitly grant on `public`. The
migrate.sh script handles this. If running manually:
```sql
GRANT ALL ON SCHEMA public TO propedge_admin;
GRANT ALL ON ALL TABLES IN SCHEMA public TO propedge_admin;
```

### App Service can't reach the DB
Firewall rule `allow-azure-services` must be present. Re-run the
firewall step from Phase 1.

### Prisma `P1001` after cutover
Connection string format issue. Azure requires
`?sslmode=require`. Without it, Prisma fails to negotiate TLS.

### Slow first request after cutover
Cold connection pool. Hit `/api/health` 2–3 times to warm it.
Subsequent requests should be sub-200ms.

---

## What to send me when running it

If anything fails, paste back:
- Which phase
- The exact command + output
- App Service logs from `az webapp log tail` if Phase 4

I'll debug interactively.
