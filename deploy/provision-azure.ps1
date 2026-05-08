# PropEdge — One-shot Azure provisioning.
#
# Creates: resource group → Postgres Flexible Server + database → App
# Service Plan + Web App. Generates a strong DB password, opens Postgres
# to all Azure services, prints the DATABASE_URL + webapp URL at the end.
#
# Idempotent-ish: re-running after a partial failure picks up where it
# left off because every existence check is wrapped in try/catch and
# falls through to the create step only when the resource is missing.
#
# Total runtime: ~8-12 min (Postgres provisioning dominates).
#
# Usage (from repo root, in PowerShell, after `az login`):
#   .\deploy\provision-azure.ps1

# CRITICAL: do NOT use $ErrorActionPreference = "Stop" here. The az CLI
# writes "ERROR: ResourceNotFound" to stderr during the harmless
# existence-check probes, and PowerShell's strict mode would treat that
# as a terminating error and abort the whole script before we ever get
# to create the resource. We use explicit error handling around each
# az invocation instead.

# Ensure az is on PATH. When this script is invoked from a fresh
# PowerShell process (e.g. by an automation runner) the post-install
# PATH refresh from `winget install` may not have propagated. Probe
# the standard install location and prepend it if needed.
if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
    $azPath = "C:\Program Files\Microsoft SDKs\Azure\CLI2\wbin"
    if (Test-Path "$azPath\az.cmd") {
        $env:Path = "$azPath;$env:Path"
        Write-Host "Added az CLI to PATH for this session: $azPath" -ForegroundColor Cyan
    } else {
        Write-Host "FATAL: az CLI not found. Install via: winget install --id Microsoft.AzureCLI -e" -ForegroundColor Red
        exit 1
    }
}

# Helper: returns $true if the resource was found, $false otherwise.
# Suppresses BOTH stderr and any non-zero exit code from az.
function Test-AzResource {
    param([scriptblock]$Probe)
    try {
        $result = & $Probe 2>$null
        if ($LASTEXITCODE -eq 0 -and $result) { return $true }
    } catch { }
    return $false
}

# Helper: invoke az and bail on real failures (not the existence
# checks). We can't use $ErrorActionPreference because of the above,
# so check $LASTEXITCODE manually after each create call.
function Invoke-AzOrFail {
    param([string]$Description, [scriptblock]$Action)
    & $Action
    if ($LASTEXITCODE -ne 0) {
        Write-Host "FATAL: $Description failed (exit $LASTEXITCODE)" -ForegroundColor Red
        exit 1
    }
}

# ---- Constants ------------------------------------------------------------
$ResourceGroup = "propedge-prod"
$Location      = "eastus"
$PgServer      = "propedge-db"
$PgUser        = "propedgeadmin"
$PgDatabase    = "propedge"
$AppPlan       = "propedge-plan"

# Webapp name must be globally unique across Azure. Append a short random
# suffix so a re-run from a different subscription doesn't collide. We
# remember the chosen name in deploy/.azure-state.json so subsequent
# steps (db migration, deploy, env vars) can read it back.
$StateFile = "$PSScriptRoot\.azure-state.json"
if (Test-Path $StateFile) {
    $state = Get-Content $StateFile | ConvertFrom-Json
    $WebApp = $state.webapp
    $PgPassword = $state.pgPassword
    Write-Host "Reusing webapp name + password from previous run: $WebApp" -ForegroundColor Cyan
} else {
    $suffix = -join ((48..57) + (97..122) | Get-Random -Count 5 | ForEach-Object {[char]$_})
    $WebApp = "propedge-api-$suffix"
    Add-Type -AssemblyName System.Web
    $PgPassword = [System.Web.Security.Membership]::GeneratePassword(28, 6)
    # Postgres password rules: avoid characters that would mangle a URL.
    $PgPassword = $PgPassword -replace '[@:/\\?#&"]', 'X'
    Write-Host "Generated webapp name: $WebApp" -ForegroundColor Cyan
}

# ---- Step 1: Resource group ----------------------------------------------
Write-Host "`n[1/5] Creating resource group $ResourceGroup..." -ForegroundColor Green
$rgExists = Test-AzResource { az group show --name $ResourceGroup --query name -o tsv }
if (-not $rgExists) {
    Invoke-AzOrFail "resource group create" {
        az group create --name $ResourceGroup --location $Location --output none
    }
} else {
    Write-Host "  Already exists." -ForegroundColor Yellow
}

# ---- Step 2 + 3: SKIPPED — Azure Postgres blocked on student sub ---------
# The Azure for Students subscription's deployment-region policy blocks
# Postgres Flexible Server creation in EVERY policy-allowed region (we
# tested all 5: canadacentral, mexicocentral, eastus, southcentralus,
# northcentralus — all return "RequestDisallowedByAzure" or "location
# restricted"). Single Server (legacy) is also gone in this CLI.
#
# Pivot: use Neon (https://neon.tech). Free 3GB Postgres, instant
# signup, gives us a connection string we can drop into App Service env.
# After signup, the user provides the connection string and we proceed
# with App Service creation here.
Write-Host "`n[2-3/5] Skipping Azure Postgres (blocked on student subscription)." -ForegroundColor Yellow
Write-Host "         Will use external Postgres. Set DATABASE_URL on App Service after." -ForegroundColor Yellow

# ---- Step 4: App Service Plan --------------------------------------------
Write-Host "`n[4/5] Creating App Service plan $AppPlan..." -ForegroundColor Green
$planExists = Test-AzResource {
    az appservice plan show --resource-group $ResourceGroup --name $AppPlan --query name -o tsv
}
if (-not $planExists) {
    Invoke-AzOrFail "app service plan create" {
        az appservice plan create `
            --resource-group $ResourceGroup `
            --name $AppPlan `
            --location $Location `
            --sku B1 `
            --is-linux `
            --output none
    }
} else {
    Write-Host "  Already exists, skipping create." -ForegroundColor Yellow
}

# ---- Step 5: Web App -----------------------------------------------------
Write-Host "`n[5/5] Creating Web App $WebApp..." -ForegroundColor Green
$webExists = Test-AzResource {
    az webapp show --resource-group $ResourceGroup --name $WebApp --query name -o tsv
}
if (-not $webExists) {
    Invoke-AzOrFail "webapp create" {
        az webapp create `
            --resource-group $ResourceGroup `
            --plan $AppPlan `
            --name $WebApp `
            --runtime "NODE:22-lts" `
            --output none
    }
} else {
    Write-Host "  Already exists, skipping create." -ForegroundColor Yellow
}

# ---- Persist state -------------------------------------------------------
$WebAppUrl   = "https://${WebApp}.azurewebsites.net"

@{
    resourceGroup = $ResourceGroup
    location      = $Location
    appPlan       = $AppPlan
    webapp        = $WebApp
    webappUrl     = $WebAppUrl
} | ConvertTo-Json | Out-File -FilePath $StateFile -Encoding utf8

# ---- Summary -------------------------------------------------------------
Write-Host "`n=================================================================" -ForegroundColor Magenta
Write-Host " PROVISIONING COMPLETE" -ForegroundColor Magenta
Write-Host "=================================================================" -ForegroundColor Magenta
Write-Host ""
Write-Host "Resource group : $ResourceGroup"
Write-Host "Webapp name    : $WebApp"
Write-Host "Webapp URL     : $WebAppUrl"
Write-Host ""
Write-Host "All values saved to $StateFile (gitignored)."
Write-Host ""
Write-Host "NEXT STEPS:" -ForegroundColor Yellow
Write-Host '  1. Sign up for Neon at https://neon.tech (30 sec, email auth)'
Write-Host '  2. Create a project, copy the connection string'
Write-Host '  3. Run .\deploy\set-backend-env.ps1 (will prompt for DATABASE_URL)'
Write-Host '  4. Run .\deploy\deploy-backend.ps1'
