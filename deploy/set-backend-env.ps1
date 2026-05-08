# PropEdge — set production env vars on Azure App Service.
#
# Reads the local backend `.env` for everything except DATABASE_URL
# (which comes from deploy/.azure-state.json — set after Neon signup),
# overlays a few prod-specific overrides (NODE_ENV, FRONTEND_URL,
# JWT_SECRET regenerated to a fresh 32-byte hex), and pushes them all
# to App Service via `az webapp config appsettings set`.
#
# Idempotent: re-running just refreshes whatever's already there.
#
# Why this exists separately from provisioning: env vars depend on
# user-supplied secrets (Neon URL, etc.) that aren't known until
# after Neon signup, so we can't bake them into provision-azure.ps1.

# Ensure az is on PATH
if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
    $azPath = "C:\Program Files\Microsoft SDKs\Azure\CLI2\wbin"
    if (Test-Path "$azPath\az.cmd") { $env:Path = "$azPath;$env:Path" }
}

# Load state (webapp name, DATABASE_URL)
$StateFile = "$PSScriptRoot\.azure-state.json"
if (-not (Test-Path $StateFile)) {
    Write-Host "FATAL: $StateFile not found. Run provision-azure.ps1 first." -ForegroundColor Red
    exit 1
}
$state = Get-Content $StateFile | ConvertFrom-Json
$WebApp = $state.webapp
$ResourceGroup = $state.resourceGroup
$DatabaseUrl = $state.databaseUrl
$WebAppUrl = $state.webappUrl

if (-not $DatabaseUrl) {
    Write-Host "FATAL: DATABASE_URL not in state file. Set it via Neon signup first." -ForegroundColor Red
    exit 1
}

# Read local .env to harvest API keys. We grep for specific keys so we
# don't accidentally upload non-secrets (like local-only HOST=0.0.0.0).
$EnvFile = "$PSScriptRoot\..\packages\backend\.env"
if (-not (Test-Path $EnvFile)) {
    Write-Host "FATAL: $EnvFile not found." -ForegroundColor Red
    exit 1
}
$envLines = Get-Content $EnvFile

function Get-EnvValue([string]$name) {
    foreach ($line in $envLines) {
        if ($line -match "^${name}=(.*)$") {
            return $matches[1].Trim('"').Trim("'")
        }
    }
    return $null
}

# Generate a fresh JWT_SECRET for production. Don't reuse the local one
# — the local-env value may have been pasted into chat or committed
# accidentally; the prod secret is generated here and ONLY persisted
# to Azure App Service. We also save a copy in state so re-runs are
# idempotent (otherwise every run would invalidate live admin sessions).
if ($state.jwtSecret) {
    $JwtSecret = $state.jwtSecret
} else {
    $bytes = New-Object byte[] 48
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $JwtSecret = [Convert]::ToBase64String($bytes) -replace '[/+=]', ''
    $state | Add-Member -NotePropertyName "jwtSecret" -NotePropertyValue $JwtSecret -Force
    $state | ConvertTo-Json | Out-File -FilePath $StateFile -Encoding utf8
}

# Compose the env-var bag for App Service.
$settings = @(
    "NODE_ENV=production",
    "PORT=3001",
    "HOST=0.0.0.0",
    "DATABASE_URL=$DatabaseUrl",
    "JWT_SECRET=$JwtSecret",
    "FRONTEND_URL=https://propedge-frontend.vercel.app",
    "CLERK_PUBLISHABLE_KEY=$(Get-EnvValue 'CLERK_PUBLISHABLE_KEY')",
    "CLERK_SECRET_KEY=$(Get-EnvValue 'CLERK_SECRET_KEY')",
    "STRIPE_SECRET_KEY=$(Get-EnvValue 'STRIPE_SECRET_KEY')",
    "STRIPE_PRICE_ID=$(Get-EnvValue 'STRIPE_PRICE_ID')",
    "STRIPE_WEBHOOK_SECRET=$(Get-EnvValue 'STRIPE_WEBHOOK_SECRET')",
    "RESEND_API_KEY=$(Get-EnvValue 'RESEND_API_KEY')",
    "EMAIL_FROM=$(Get-EnvValue 'EMAIL_FROM')",
    "SENTRY_DSN=$(Get-EnvValue 'SENTRY_DSN')",
    "GEMINI_API_KEY=$(Get-EnvValue 'GEMINI_API_KEY')",
    "ANTHROPIC_API_KEY=$(Get-EnvValue 'ANTHROPIC_API_KEY')",
    "ODDS_API_KEY=$(Get-EnvValue 'ODDS_API_KEY')",
    "ADMIN_EMAILS=$(Get-EnvValue 'ADMIN_EMAILS')",
    # Disable scheduler in App Service single-instance mode until we've
    # smoke-tested. Re-enable by setting SCHEDULER_ENABLED=true later.
    "SCHEDULER_ENABLED=false",
    # Tell Oryx (Azure's build pipeline) to skip the build — we ship
    # a built Docker image, not source. Without this, App Service tries
    # to npm-install at start which won't work because we don't ship
    # node_modules in source.
    "SCM_DO_BUILD_DURING_DEPLOYMENT=false",
    "WEBSITES_PORT=3001"
)

# Filter out empty values (Get-EnvValue returns null/empty for missing
# keys; passing those to az would explicitly null the setting which is
# usually not what we want).
$cleanSettings = $settings | Where-Object { $_ -match "=.+$" }
$skipped = $settings | Where-Object { $_ -notmatch "=.+$" } | ForEach-Object { ($_ -split '=')[0] }
if ($skipped.Count -gt 0) {
    Write-Host "Skipping empty values: $($skipped -join ', ')" -ForegroundColor Yellow
}

Write-Host "`nUploading $($cleanSettings.Count) env vars to App Service '$WebApp'..." -ForegroundColor Green
$result = az webapp config appsettings set `
    --resource-group $ResourceGroup `
    --name $WebApp `
    --settings @cleanSettings `
    --output none
if ($LASTEXITCODE -ne 0) {
    Write-Host "FATAL: az webapp config appsettings set failed." -ForegroundColor Red
    exit 1
}
Write-Host "Env vars set successfully." -ForegroundColor Green
Write-Host "`nNext: run .\deploy\deploy-backend.ps1 to push the Docker image."
