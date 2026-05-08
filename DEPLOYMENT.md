# PropEdge — Production Deployment Guide

Stack: Vercel (frontend) + Azure App Service (backend) + Azure Postgres + Cloudflare (DNS/CDN/WAF) + Clerk (auth) + Stripe (payments) + Resend (email) + Sentry (errors) + PostHog (product analytics).

## 0. Prerequisites checklist

Before starting, sign up for and have credentials ready for:

- [ ] **Azure** — your free credit account ($200 + 12-month free tier)
- [ ] **Vercel** — free account, GitHub-linked
- [ ] **Cloudflare** — free account, register your domain here for cheap (~$8.50/yr for `.com`)
- [ ] **Clerk** — free up to 10K MAU; create an "Application"
- [ ] **Stripe** — start in test mode, switch to live keys once verified
- [ ] **Resend** — free up to 3K emails/month; verify your sender domain
- [ ] **Sentry** — free up to 5K errors/month; create one project per service
- [ ] **PostHog** — free up to 1M events/month; create one project

Local prereqs:
- [ ] `az` CLI installed and logged in
- [ ] `vercel` CLI installed (`npm i -g vercel`)
- [ ] `psql` for the Postgres migration
- [ ] Your local DB seeded with the data you want migrated

---

## 1. Provision Azure resources

### 1a. Create resource group

```bash
az group create --name propedge-prod --location eastus
```

### 1b. Create Postgres Flexible Server

```bash
# Replace ADMIN_PASSWORD with a strong random string and save it.
az postgres flexible-server create \
  --resource-group propedge-prod \
  --name propedge-db \
  --location eastus \
  --admin-user propedgeadmin \
  --admin-password "ADMIN_PASSWORD" \
  --sku-name Standard_B1ms \
  --tier Burstable \
  --storage-size 32 \
  --version 16 \
  --public-access 0.0.0.0
```

The `--public-access 0.0.0.0` opens the server to all Azure services + your current IP (Azure auto-detects). For production lock this down to App Service's outbound IPs only — see step 1d below.

### 1c. Create the database

```bash
az postgres flexible-server db create \
  --resource-group propedge-prod \
  --server-name propedge-db \
  --database-name propedge
```

Connection string format:
```
postgresql://propedgeadmin:ADMIN_PASSWORD@propedge-db.postgres.database.azure.com:5432/propedge?sslmode=require
```

### 1d. Create App Service Plan + Web App

```bash
# B1 = 1.75 GB RAM, ~$13/mo, free with credit
az appservice plan create \
  --resource-group propedge-prod \
  --name propedge-plan \
  --location eastus \
  --sku B1 \
  --is-linux

az webapp create \
  --resource-group propedge-prod \
  --plan propedge-plan \
  --name propedge-api \
  --runtime "NODE:20-lts"
```

App URL: `https://propedge-api.azurewebsites.net`. After your custom domain is wired (step 4), change to `api.propedge.app`.

### 1e. Lock down Postgres to App Service IPs only

```bash
# Get the App Service's outbound IPs (these are the IPs your backend
# will use when connecting to Postgres):
az webapp show --resource-group propedge-prod --name propedge-api \
  --query "outboundIpAddresses" --output tsv

# Then add a firewall rule for each (or use the broader range, e.g.
# the App Service's region-specific IP range):
az postgres flexible-server firewall-rule create \
  --resource-group propedge-prod \
  --name propedge-db \
  --rule-name allow-app-service \
  --start-ip-address <FROM_OUTPUT> \
  --end-ip-address <FROM_OUTPUT>
```

You can also leave `--public-access 0.0.0.0` for simplicity initially — the connection still requires SSL + valid credentials. Tighten later.

---

## 2. Migrate the database

### 2a. Dump local Postgres

```bash
# From your local machine where the dev DB lives:
pg_dump \
  --no-owner --no-privileges --no-acl \
  -h localhost -p 5433 -U postgres -d propedge_dev \
  -F c -f propedge.dump
```

### 2b. Restore to Azure

```bash
pg_restore \
  --no-owner --no-privileges --no-acl --clean --if-exists \
  -h propedge-db.postgres.database.azure.com -p 5432 \
  -U propedgeadmin -d propedge \
  propedge.dump
# Will prompt for password.
```

### 2c. Apply Prisma schema

```bash
cd packages/backend
DATABASE_URL="<azure-connection-string>" npx prisma migrate deploy
# OR if you've never used migrate (only `prisma db push` so far):
DATABASE_URL="<azure-connection-string>" npx prisma db push
```

Verify with a query:
```bash
DATABASE_URL="<azure-connection-string>" npx prisma studio
```

---

## 3. Configure third-party integrations

### 3a. Clerk

1. Go to https://dashboard.clerk.com → create an Application called "PropEdge"
2. **API Keys** → copy the Publishable Key (`pk_test_...`) and Secret Key (`sk_test_...`)
3. **Domains** → add `https://propedge.app` (production) and `https://propedge-staging.vercel.app` (preview)
4. **JWT Templates** → optional, but if you create a "default" template, the backend's `verifyClerkJwt` will use the standard claims

### 3b. Stripe

1. https://dashboard.stripe.com → switch to Test mode initially
2. **Products** → create "PropEdge Subscription" with a recurring price of **$7.99/month USD**
3. Copy the Price ID (`price_...`) — that's `STRIPE_PRICE_ID` in env
4. **Developers → API keys** → copy the Secret Key (`sk_test_...`)
5. **Webhooks** → Add endpoint:
   - URL: `https://api.propedge.app/api/billing/webhook`
   - Events: `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.payment_failed`
   - Copy the signing secret (`whsec_...`) → that's `STRIPE_WEBHOOK_SECRET`
6. **Customer Portal** → Settings → enable, allow customers to cancel & update payment method

When ready for production: flip dashboard to Live mode, repeat steps 3–5 with live keys.

### 3c. Resend

1. https://resend.com → add your sending domain (`propedge.app`)
2. Add the DNS records Resend gives you (DKIM, SPF, MX) at Cloudflare
3. Wait for verification (usually <10 min)
4. Copy the API key (`re_...`)

### 3d. Sentry

1. https://sentry.io → create two projects: `propedge-frontend` (React) and `propedge-backend` (Node)
2. Copy each DSN (`https://<key>@<project>.ingest.sentry.io/<id>`)

### 3e. PostHog

1. https://app.posthog.com → create a project "PropEdge"
2. Copy the Project API Key (`phc_...`)
3. Note the API host (`https://us.i.posthog.com` or `https://eu.i.posthog.com`)

---

## 4. Deploy backend to Azure App Service

### 4a. Set environment variables

```bash
az webapp config appsettings set \
  --resource-group propedge-prod \
  --name propedge-api \
  --settings \
    NODE_ENV=production \
    DATABASE_URL="postgresql://propedgeadmin:ADMIN_PASSWORD@propedge-db.postgres.database.azure.com:5432/propedge?sslmode=require" \
    JWT_SECRET="$(openssl rand -hex 32)" \
    FRONTEND_URL="https://propedge.app" \
    CLERK_PUBLISHABLE_KEY="pk_live_..." \
    CLERK_SECRET_KEY="sk_live_..." \
    STRIPE_SECRET_KEY="sk_live_..." \
    STRIPE_PRICE_ID="price_..." \
    STRIPE_WEBHOOK_SECRET="whsec_..." \
    RESEND_API_KEY="re_..." \
    EMAIL_FROM="PropEdge <picks@propedge.app>" \
    SENTRY_DSN="https://...@sentry.io/..." \
    GEMINI_API_KEY="AIza..." \
    ANTHROPIC_API_KEY="sk-ant-..." \
    ODDS_API_KEY="..."
```

### 4b. Deploy via container

The `Dockerfile` at `packages/backend/Dockerfile` is the entrypoint. Two options:

**Option A — direct deploy from local source** (simplest):
```bash
cd packages/backend
az webapp up \
  --resource-group propedge-prod \
  --name propedge-api \
  --runtime "NODE:20-lts" \
  --location eastus
```

**Option B — GitHub Actions auto-deploy**:
```bash
az webapp deployment github-actions add \
  --resource-group propedge-prod \
  --name propedge-api \
  --repo "<your-org>/<your-repo>" \
  --branch main \
  --runtime "NODE:20-lts"
```
This adds a `.github/workflows/azure-webapps-node.yml` to your repo. Push to `main` → Azure builds + deploys automatically.

### 4c. Verify backend

```bash
curl https://propedge-api.azurewebsites.net/api/health
# Expected: {"status":"ok","timestamp":"..."}
```

---

## 5. Deploy frontend to Vercel

### 5a. Set environment variables

In Vercel dashboard → Project → Settings → Environment Variables:

```
VITE_API_URL=https://api.propedge.app
VITE_CLERK_PUBLISHABLE_KEY=pk_live_...
VITE_SENTRY_DSN=https://...@sentry.io/... (frontend project's DSN)
VITE_POSTHOG_KEY=phc_...
VITE_POSTHOG_HOST=https://us.i.posthog.com
```

### 5b. Connect repo + deploy

```bash
cd packages/frontend
vercel link
# Follow prompts to link to your Vercel project
vercel --prod
```

Or wire to GitHub for auto-deploy on push.

### 5c. Verify

Visit `https://<your-deploy>.vercel.app`. Should see the landing page. Click "Start 3-day free trial" → Clerk modal → fill form → redirected to Stripe Checkout (test mode card: `4242 4242 4242 4242`, any future expiry, any CVC).

---

## 6. Wire Cloudflare DNS + custom domain

### 6a. Buy/transfer domain via Cloudflare

Cloudflare Registrar: at-cost pricing (`.com` is ~$8.50/yr, no markup). https://dash.cloudflare.com → Domains → Register Domain.

### 6b. Set DNS records

In Cloudflare → DNS → Records:

| Type | Name | Content | Proxy |
|---|---|---|---|
| CNAME | propedge.app | cname.vercel-dns.com | Proxied (orange cloud) |
| CNAME | www | cname.vercel-dns.com | Proxied |
| CNAME | api | propedge-api.azurewebsites.net | Proxied |

Add Resend's DKIM/SPF records (whatever Resend dashboard told you):

| Type | Name | Content |
|---|---|---|
| TXT | resend._domainkey | (from Resend) |
| TXT | @ (or propedge.app) | v=spf1 include:_spf.resend.com ~all |
| TXT | _dmarc | v=DMARC1; p=quarantine; rua=mailto:dmarc@propedge.app |

### 6c. SSL/TLS

Cloudflare → SSL/TLS → Overview → set to **Full (strict)**. Cloudflare handles the public cert; your origin (Azure App Service) gets its own cert via Azure's free managed cert.

### 6d. Add custom domain to Vercel

Vercel → Project → Settings → Domains → Add `propedge.app` and `www.propedge.app`. Vercel will validate via the CNAME you set.

### 6e. Add custom domain to Azure App Service

```bash
az webapp config hostname add \
  --resource-group propedge-prod \
  --webapp-name propedge-api \
  --hostname api.propedge.app

# Enable managed cert for the custom domain:
az webapp config ssl create \
  --resource-group propedge-prod \
  --name propedge-api \
  --hostname api.propedge.app
```

### 6f. Update Stripe webhook URL

In Stripe dashboard → Webhooks → edit endpoint → change URL to `https://api.propedge.app/api/billing/webhook`.

---

## 7. Schedulers (cron-like ingest jobs)

The backend currently runs ingest crons inside the Fastify process via `services/scheduler.ts`. Two options for production:

**Option A — keep crons in App Service** (easiest, costs nothing extra). Add to env: `ENABLE_SCHEDULER=true`. The scheduler runs in-process. Drawback: if App Service scales to multiple instances, you'd run crons in duplicate. For B1 single-instance, fine.

**Option B — move to Azure Functions Timer Triggers** (cleaner, scales horizontally). Create a separate Functions app, write Timer-triggered functions for each cron job that hit your Fastify backend's `/api/ingest/*` endpoints. Requires a refactor.

For launch, go with Option A. Migrate to Option B once you scale past 1 backend instance.

---

## 8. Smoke test the full flow

1. Visit `https://propedge.app` → see landing page
2. Click **"Start 3-day free trial"** → Clerk signup modal
3. Fill in email + password → modal closes, page reloads
4. Auto-redirect to Stripe Checkout → see $7.99/mo plan with "Free for first 3 days"
5. Enter test card `4242 4242 4242 4242` → submit
6. Stripe redirects to `/onboarding/success?session_id=...`
7. Page polls `/api/billing/subscription` → status flips to `trialing` → redirected to `/dashboard`
8. Click into a Best Bets pick → analysis loads (gated behind subscription)
9. Click **User menu (top right) → Manage subscription** → Stripe Customer Portal opens

### Webhook verification

Trigger a test event from Stripe dashboard → Developers → Webhooks → "Send test webhook" → check the App Service logs:

```bash
az webapp log tail --resource-group propedge-prod --name propedge-api
```

Expected: `[stripe-webhook] subscription sub_xxx for customer cus_xxx — processed`

---

## 9. Going from test → live

1. **Stripe**: switch dashboard to Live mode, regenerate `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID`, `STRIPE_WEBHOOK_SECRET`. Update App Service settings. Update webhook URL.
2. **Clerk**: switch instance from "Development" to "Production". Update `CLERK_PUBLISHABLE_KEY` (pk_live_) and `CLERK_SECRET_KEY` (sk_live_). Update both App Service AND Vercel env.
3. **Sentry/PostHog**: nothing to switch — same DSN/key works for any env. Set `environment: production` in init (already done).
4. **Resend**: confirm sender domain is verified before going live, otherwise emails will land in spam.

---

## 10. Operational runbook

### Watching logs

```bash
# Backend (App Service):
az webapp log tail --resource-group propedge-prod --name propedge-api

# Frontend (Vercel):
vercel logs propedge.app

# Stripe webhook events:
# https://dashboard.stripe.com/webhooks → click endpoint → "Logs" tab
```

### Restarting the backend

```bash
az webapp restart --resource-group propedge-prod --name propedge-api
```

### Scaling up

```bash
# B2 = 3.5 GB RAM, ~$26/mo
az appservice plan update --resource-group propedge-prod --name propedge-plan --sku B2

# Or scale out (multiple instances) — requires moving crons to Functions:
az appservice plan update --resource-group propedge-prod --name propedge-plan --number-of-workers 2
```

### Database backup

Azure Postgres Flexible Server includes 7-day automatic backups. To create a manual snapshot before a risky migration:

```bash
az postgres flexible-server backup create \
  --resource-group propedge-prod \
  --name propedge-db \
  --backup-name "pre-migration-$(date +%Y%m%d-%H%M)"
```

### Cost monitoring

```bash
az consumption usage list --start-date 2026-05-01 --end-date 2026-05-31
```

Set up budget alerts in Azure Portal → Cost Management → Budgets to get pinged at 50% / 80% / 100% of your credit.

---

## Required environment variables

### Backend (App Service)

| Var | Source |
|---|---|
| `NODE_ENV` | `production` |
| `DATABASE_URL` | Azure Postgres connection string |
| `JWT_SECRET` | `openssl rand -hex 32` |
| `FRONTEND_URL` | `https://propedge.app` |
| `CLERK_PUBLISHABLE_KEY` | Clerk dashboard |
| `CLERK_SECRET_KEY` | Clerk dashboard |
| `STRIPE_SECRET_KEY` | Stripe dashboard |
| `STRIPE_PRICE_ID` | Stripe dashboard (your $7.99/mo price) |
| `STRIPE_WEBHOOK_SECRET` | Stripe dashboard webhook |
| `RESEND_API_KEY` | Resend dashboard |
| `EMAIL_FROM` | `PropEdge <picks@propedge.app>` |
| `SENTRY_DSN` | Sentry backend project |
| `GEMINI_API_KEY` | Google AI Studio |
| `ANTHROPIC_API_KEY` | (optional, fallback for AI prose) |
| `ODDS_API_KEY` | (existing) |

### Frontend (Vercel)

| Var | Source |
|---|---|
| `VITE_API_URL` | `https://api.propedge.app` |
| `VITE_CLERK_PUBLISHABLE_KEY` | Clerk dashboard (same as backend's) |
| `VITE_SENTRY_DSN` | Sentry frontend project |
| `VITE_POSTHOG_KEY` | PostHog dashboard |
| `VITE_POSTHOG_HOST` | `https://us.i.posthog.com` |

---

## Costs at launch (with Azure credit)

| Service | Cost |
|---|---|
| Azure App Service B1 | ~$13/mo (FREE w/ credit for ~15 months) |
| Azure Postgres B1ms | ~$13/mo (FREE w/ credit) |
| Azure Functions (if used) | $0 (within free tier) |
| Vercel Hobby | $0 |
| Clerk (up to 10K MAU) | $0 |
| Stripe | per-transaction (2.9% + $0.30) |
| Resend (up to 3K emails/mo) | $0 |
| Sentry (up to 5K errors/mo) | $0 |
| PostHog (up to 1M events/mo) | $0 |
| Cloudflare (DNS + CDN + WAF) | $0 |
| Domain (Cloudflare registrar) | ~$0.71/mo (~$8.50/yr) |
| **Total** | **~$0.71/mo** for the first ~15 months |

After Azure credit expires: ~$26/mo (App Service + Postgres) + per-transaction Stripe fees.

## Quick start once you've signed up for everything

```bash
# 1. Provision Azure (15 min)
./deploy/provision-azure.sh  # See section 1

# 2. Migrate Postgres (5-10 min)
./deploy/migrate-db.sh        # See section 2

# 3. Set env vars (one-time)
./deploy/set-env-vars.sh      # See section 4a

# 4. Deploy
cd packages/backend && az webapp up --resource-group propedge-prod --name propedge-api
cd ../frontend && vercel --prod

# 5. Smoke test
curl https://api.propedge.app/api/health
open https://propedge.app
```
