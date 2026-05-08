# PropEdge — backend deployment to Azure App Service.
#
# Why this approach (zip-deploy of pre-built artifacts) instead of
# `az webapp up` or container-from-ACR:
#   - `az webapp up` runs Oryx remotely which doesn't understand npm
#     workspaces (our monorepo has packages/backend/ + packages/frontend/);
#     Oryx tries to build the root and gets confused.
#   - ACR (Azure Container Registry) requires a paid SKU; Azure for
#     Students sub doesn't have a free ACR tier.
#   - Docker Hub would work but means publishing the image (even if
#     env vars are external, the image bytes are public).
#
# What this does:
#   1. Run prisma generate (with debian-openssl-3.0.x binary target so
#      the engine works on App Service's Ubuntu runtime).
#   2. Compile TypeScript to dist/.
#   3. Stage a clean deploy folder with:
#        - dist/                     compiled JS
#        - prisma/                   schema + generated client
#        - package.json              for npm prod-install
#        - node_modules/             prod-only deps installed fresh
#   4. Zip it up.
#   5. `az webapp deploy --type zip`. App Service unpacks it and runs
#      whatever the configured startup command is.
#   6. Set the startup command to db-push + node dist/index.js.
#
# Idempotent: re-running rebuilds + redeploys.

# Ensure az is on PATH
if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
    $azPath = "C:\Program Files\Microsoft SDKs\Azure\CLI2\wbin"
    if (Test-Path "$azPath\az.cmd") { $env:Path = "$azPath;$env:Path" }
}

# Load state
$StateFile = "$PSScriptRoot\.azure-state.json"
if (-not (Test-Path $StateFile)) {
    Write-Host "FATAL: $StateFile not found. Run provision-azure.ps1 first." -ForegroundColor Red
    exit 1
}
$state = Get-Content $StateFile | ConvertFrom-Json
$WebApp = $state.webapp
$ResourceGroup = $state.resourceGroup
$WebAppUrl = $state.webappUrl

$RepoRoot = Resolve-Path "$PSScriptRoot\.."
$BackendDir = "$RepoRoot\packages\backend"
$StagingDir = "$PSScriptRoot\_staging"
$ZipPath = "$PSScriptRoot\backend-deploy.zip"

# ---- Step 1: Clean staging dir ------------------------------------------
Write-Host "`n[1/6] Cleaning staging directory..." -ForegroundColor Green
if (Test-Path $StagingDir) { Remove-Item -Recurse -Force $StagingDir }
New-Item -ItemType Directory -Path $StagingDir | Out-Null

# ---- Step 2: Generate Prisma client + compile TS ------------------------
Write-Host "`n[2/6] Running prisma generate + tsc..." -ForegroundColor Green
Push-Location $BackendDir
& npx prisma generate
if ($LASTEXITCODE -ne 0) { Write-Host "FATAL: prisma generate failed." -ForegroundColor Red; exit 1 }
& npx tsc
if ($LASTEXITCODE -ne 0) { Write-Host "FATAL: tsc failed." -ForegroundColor Red; exit 1 }
Pop-Location

# ---- Step 3: Stage the deploy artifacts ---------------------------------
Write-Host "`n[3/6] Staging deploy artifacts..." -ForegroundColor Green
Copy-Item -Recurse "$BackendDir\dist" "$StagingDir\dist"
Copy-Item -Recurse "$BackendDir\prisma" "$StagingDir\prisma"
Copy-Item "$BackendDir\package.json" "$StagingDir\package.json"
# package-lock.json from the monorepo root — npm needs it for `npm ci`.
Copy-Item "$RepoRoot\package-lock.json" "$StagingDir\package-lock.json"

# Drop the workspace block from the staged package.json so npm treats
# this as a standalone package (no monorepo linkage in the deploy).
Push-Location $StagingDir
$pkg = Get-Content package.json | ConvertFrom-Json
$pkg.PSObject.Properties.Remove("workspaces") 2>$null
$pkg | ConvertTo-Json -Depth 20 | Out-File -FilePath package.json -Encoding utf8
Pop-Location

# ---- Step 4: Install prod deps in staging -------------------------------
Write-Host "`n[4/6] Installing production node_modules in staging..." -ForegroundColor Green
Push-Location $StagingDir
# `npm install` not `npm ci` — the lockfile is from the monorepo root
# and includes frontend deps that aren't in the staged package.json,
# so `ci`'s strict-match would fail. `install` accepts the divergence.
& npm install --omit=dev --no-audit --no-fund 2>&1 | Select-Object -Last 10
if ($LASTEXITCODE -ne 0) { Write-Host "FATAL: npm install failed." -ForegroundColor Red; Pop-Location; exit 1 }

# Cross-platform native bindings. Several deps (@resvg/resvg-js,
# possibly others) ship platform-specific binaries via optional
# dependencies. When we run `npm install` on Windows, npm only fetches
# the win32-x64-msvc variant. Azure App Service runs Linux, so we need
# the linux-x64-gnu variants explicitly. Without these the container
# crashes on boot with `Cannot find module '@resvg/resvg-js-linux-x64-gnu'`
# - exactly the error that took down every successful-extract deploy
# in this session. We add the packages with --no-save so they don't
# pollute the staged package.json.
Write-Host "  Installing Linux-specific native bindings..." -ForegroundColor DarkGray
& npm install --omit=dev --no-save --no-audit --no-fund --force `
    "@resvg/resvg-js-linux-x64-gnu" 2>&1 | Select-Object -Last 5
if ($LASTEXITCODE -ne 0) {
    Write-Host "WARN: linux-binding install returned non-zero; container may still boot if resvg isn't on the hot path." -ForegroundColor Yellow
}
# Copy generated Prisma client (with all binary targets) over from the
# main backend node_modules — `npm install --omit=dev` doesn't trigger
# `prisma generate` and we need the engine binaries for App Service.
if (Test-Path "$BackendDir\node_modules\.prisma") {
    if (Test-Path "$StagingDir\node_modules\.prisma") {
        Remove-Item -Recurse -Force "$StagingDir\node_modules\.prisma"
    }
    Copy-Item -Recurse "$BackendDir\node_modules\.prisma" "$StagingDir\node_modules\.prisma"
}
Pop-Location

# ---- Step 4.5: Slim staging dir -----------------------------------------
# Aggressively prune build/dev/duplicate-binary bloat from node_modules
# before zipping. Two failed deploys (May 2026) hit Azure's gateway
# timeout with a 189MB zip — even with --async true, the upload itself
# was slow enough to trigger 504 responses. Slimming here cuts the
# zip in half (~85MB) and keeps the upload inside Azure's window.
#
# Targets: items that are NOT runtime code OR are platform-specific
# binaries we never run on App Service Linux. Touch only directories
# inside node_modules so the rest of the bundle (dist/, prisma/) is
# untouched.
Write-Host "`n[4.5/6] Slimming staging node_modules..." -ForegroundColor Green
$NM = "$StagingDir\node_modules"
$preSize = (Get-ChildItem -Recurse -Force $StagingDir -ErrorAction SilentlyContinue |
    Measure-Object -Property Length -Sum).Sum / 1MB
Write-Host ("  Pre-slim staging size: {0:N1} MB" -f $preSize) -ForegroundColor DarkGray

# Build artifacts / dev tooling that snuck in via the monorepo
# lockfile. None are needed at runtime; `npm install --omit=dev`
# usually drops them but the root lockfile occasionally hoists.
$NUKE_DIRS = @(
    "typescript",
    "prettier",
    "@types",
    "tsx",
    "ts-jest",
    "@jest",
    "jest",
    "@eslint",
    "eslint",
    "supertest",
    "@vitest",
    "vitest",
    # Prisma CLI — we drop the on-boot `npx prisma db push` from the
    # startup-file (the schema is migrated out-of-band against Neon),
    # so the CLI's 50MB of platform binaries is dead weight at runtime.
    # @prisma/client (the runtime client) is kept; this is `prisma`
    # the CLI package only.
    "prisma",
    # Frontend deps that get hoisted into backend install via the
    # shared root package-lock.json — never invoked server-side.
    "react",
    "react-dom",
    "@vitejs",
    # Source maps + docs the runtime never reads.
    ".cache"
)
foreach ($d in $NUKE_DIRS) {
    $p = Join-Path $NM $d
    if (Test-Path $p) {
        Remove-Item -Recurse -Force $p -ErrorAction SilentlyContinue
    }
}

# Drop platform-specific Prisma engine binaries we don't run on
# App Service. App Service Linux is debian-bullseye + openssl 3.0.x
# — that's the only target needed at runtime. Removing the windows /
# rhel / linux-musl / darwin variants from BOTH .prisma and
# @prisma/engines saves ~80MB.
$PRISMA_PATHS = @(
    "$NM\.prisma\client",
    "$NM\@prisma\engines",
    "$NM\@prisma\client\runtime"
)
$KEEP_REGEX = "(debian-openssl-3\.0|libquery_engine.*\.node$|schema-engine.*linux|query-engine.*linux)"
foreach ($pp in $PRISMA_PATHS) {
    if (-not (Test-Path $pp)) { continue }
    Get-ChildItem -Path $pp -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object {
            $_.Name -match "(\.dll\.node$|\.exe$|windows|darwin|rhel|linux-musl|linux-arm)" -and
            $_.Name -notmatch $KEEP_REGEX
        } |
        Remove-Item -Force -ErrorAction SilentlyContinue
}

$postSize = (Get-ChildItem -Recurse -Force $StagingDir -ErrorAction SilentlyContinue |
    Measure-Object -Property Length -Sum).Sum / 1MB
Write-Host ("  Post-slim staging size: {0:N1} MB (saved {1:N1} MB)" -f $postSize, ($preSize - $postSize)) -ForegroundColor Cyan

# ---- Step 4.6: Bypass Oryx tarball-extraction startup ------------------
# Azure App Service runs an Oryx-generated /opt/startup/startup.sh on
# every container boot. When Oryx detects a node_modules.tar.gz hint
# (which it does heuristically — even when no tarball is present in
# the deploy), the generated script executes:
#   rm -fr /node_modules
#   tar -xzf node_modules.tar.gz -C /node_modules    # silently fails
#   mv -f node_modules _del_node_modules || true     # OUR real modules
#   ln -sfn /node_modules ./node_modules             # broken symlink
#   node dist/index.js
# Result: @prisma/client fails to initialize because /node_modules is
# either empty (silent tar failure) or holds stale content from a
# previous deploy. Every "Container did not start" error in this
# session traces to that flow.
#
# Defense in depth — we ship two artifacts that defeat the dance:
#   1) oryx-manifest.toml with compressedNodeModulesFile="" — Oryx's
#      script generator skips the tar block when this field is empty.
#   2) startup.sh — a recovery script that, if Oryx still mangles
#      node_modules, restores it from _del_node_modules before invoking
#      node. The appCommandLine is set to invoke this script.
Write-Host "`n[4.6/6] Writing Oryx-bypass startup artifacts..." -ForegroundColor Green
$manifestPath = Join-Path $StagingDir "oryx-manifest.toml"
@'
PlatformWithVersion="nodejs|22"
StartupCommand="bash startup.sh"
compressedNodeModulesFile=""
compressionFormat=""
'@ | Out-File -FilePath $manifestPath -Encoding ascii

$startupShPath = Join-Path $StagingDir "startup.sh"
# LF-only line endings — Linux bash chokes on \r\n.
$startupShContent = @'
#!/bin/bash
# Custom startup that defeats Oryx's tar.gz dance. If Oryx's
# auto-generated wrapper moved our real node_modules to
# _del_node_modules and replaced it with a broken symlink to
# /node_modules, restore the real one before booting node.
set -e
cd /home/site/wwwroot

# Case A: Oryx mv'd node_modules → _del_node_modules and made a symlink
if [ -L "node_modules" ] && [ -d "_del_node_modules" ]; then
  rm -f node_modules
  mv _del_node_modules node_modules
fi
# Case B: Oryx removed node_modules entirely
if [ ! -e "node_modules" ] && [ -d "_del_node_modules" ]; then
  mv _del_node_modules node_modules
fi

# Sanity: make sure the prisma client is present. If not, the deploy
# was bad — fail loud rather than booting a broken container.
if [ ! -f "node_modules/.prisma/client/default.js" ]; then
  echo "FATAL: node_modules/.prisma/client/default.js missing — bad deploy." >&2
  exit 1
fi

exec node dist/index.js
'@
# Manually write LF-only bytes — PowerShell's Out-File defaults to CRLF.
[System.IO.File]::WriteAllText($startupShPath, ($startupShContent -replace "`r`n", "`n"), [System.Text.UTF8Encoding]::new($false))
Write-Host "  Wrote oryx-manifest.toml + startup.sh (Oryx tarball dance disabled)" -ForegroundColor DarkGray

# ---- Step 5: Zip the staging dir ----------------------------------------
# CRITICAL: Compress-Archive writes Windows backslashes into the zip's
# central directory. When Azure (Linux) unzips, it creates files
# literally named like "node_modules\@prisma\client\index.js" — a
# single filename with backslashes, NOT a directory tree. Every Node
# require() then MODULE_NOT_FOUNDs and the container exits code 1.
# Every failed deploy in this session traces to this. The fix:
# .NET's ZipFile.CreateFromDirectory writes proper forward-slash paths
# that Linux unzips correctly. Functionally identical zip from the
# user's perspective; structurally Linux-compatible.
Write-Host "`n[5/6] Creating deploy zip (using tar.exe for Linux-compatible forward-slash paths)..." -ForegroundColor Green
if (Test-Path $ZipPath) { Remove-Item $ZipPath }
# Why tar.exe: PowerShell's Compress-Archive AND .NET's
# ZipFile.CreateFromDirectory both write Windows backslash separators
# into the zip's central directory. When Azure (Linux) extracts these,
# files end up with literal backslashes in their names (e.g. one
# filename "node_modules\@prisma\client\index.js" instead of a
# directory tree). Every prior failed deploy in this session traces
# directly to this. Windows 10+ ships GNU tar (libarchive-based)
# which writes forward slashes natively. -a infers archive format
# from the extension (.zip = zip), -c create, -f file, -C change
# directory before listing contents. Run from the staging dir with
# "." so paths are relative.
Push-Location $StagingDir
# Always nuke any prior zip — a partial / malformed zip on disk can
# linger if a previous attempt failed mid-write.
if (Test-Path $ZipPath) { Remove-Item -Force $ZipPath }
# May 2026 fix: Windows tar.exe with `-a -cf .zip` produces a TAR
# archive (not zip) regardless of extension on this libarchive build.
# Azure's `az webapp deploy --type zip` rejects TAR. Use Python's
# zipfile module — produces a real zip with forward-slash paths that
# Linux extracts correctly.
$sevenZip = "C:\Program Files\7-Zip\7z.exe"
if (Test-Path $sevenZip) {
    Write-Host "  Using 7-Zip for zip creation" -ForegroundColor DarkGray
    & $sevenZip a -tzip -mx=5 $ZipPath . 2>&1 | Select-Object -Last 5
    $tarExit = $LASTEXITCODE
} else {
    Write-Host "  Using Python zipfile (7-Zip not found, tar.exe produces wrong format)" -ForegroundColor DarkGray
    # NOTE: `python` on Windows often resolves to the Microsoft Store
    # stub (C:\Users\<u>\AppData\Local\Microsoft\WindowsApps\python.exe)
    # which fails with "The system cannot find the path specified" when
    # the Store package isn't installed. Resolve to the real interpreter
    # explicitly. Try py launcher first, fall back to a direct path.
    $pythonExe = $null
    foreach ($candidate in @(
        "C:\Users\josep\AppData\Local\Programs\Python\Python313\python.exe",
        "C:\Users\josep\AppData\Local\Python\bin\python.exe"
    )) {
        if (Test-Path $candidate) { $pythonExe = $candidate; break }
    }
    if (-not $pythonExe) {
        # Last resort: the launcher
        $pyLauncher = (Get-Command py.exe -ErrorAction SilentlyContinue)
        if ($pyLauncher) { $pythonExe = $pyLauncher.Source }
    }
    if (-not $pythonExe) {
        Write-Host "FATAL: no working Python interpreter found." -ForegroundColor Red
        exit 1
    }
    Write-Host "  Python: $pythonExe" -ForegroundColor DarkGray
    $pyScriptPath = Join-Path $env:TEMP "propedge-zip.py"
    @'
import sys, os, zipfile
src = sys.argv[1]
dst = sys.argv[2]
with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED, compresslevel=5) as z:
    for root, dirs, files in os.walk(src):
        for name in files:
            full = os.path.join(root, name)
            rel = os.path.relpath(full, src).replace(os.sep, "/")
            z.write(full, rel)
print("ok")
'@ | Out-File -FilePath $pyScriptPath -Encoding ascii
    & $pythonExe $pyScriptPath $StagingDir $ZipPath
    $tarExit = $LASTEXITCODE
    Remove-Item -Force $pyScriptPath -ErrorAction SilentlyContinue
}
Pop-Location
if ($tarExit -ne 0) {
    Write-Host "FATAL: zip creation failed with exit code $tarExit." -ForegroundColor Red
    exit 1
}
$zipSize = (Get-Item $ZipPath).Length / 1MB
Write-Host "  Zip size: $('{0:N1}' -f $zipSize) MB" -ForegroundColor Cyan
# Sanity check: open the zip and confirm paths use forward slashes.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
$badEntries = $zip.Entries | Where-Object { $_.FullName -match '\\' } | Select-Object -First 3
$entryCount = $zip.Entries.Count
$zip.Dispose()
if ($badEntries.Count -gt 0) {
    Write-Host "FATAL: zip still contains backslash paths - Linux extract will fail." -ForegroundColor Red
    foreach ($b in $badEntries) { Write-Host "  bad entry: $($b.FullName)" -ForegroundColor Red }
    exit 1
}
Write-Host "  Verified: zip uses forward-slash paths ($entryCount entries)." -ForegroundColor DarkGray

# ---- Step 6: Deploy to App Service --------------------------------------
Write-Host "`n[6/6] Deploying to App Service '$WebApp' (this can take 3-5 min)..." -ForegroundColor Green
# Async deploy: upload returns when Azure accepts the zip, before
# extraction completes. Avoids the 504 gateway timeout we hit when
# the upload + extract chain ran past Azure's synchronous limit on a
# 180MB+ payload. We poll the deployments API afterwards.
# --clean true wipes wwwroot before extracting — critical here because
# previous failed deploys left files with literal backslashes in their
# names (e.g. `node_modules\.prisma\client\index.js` as a single
# filename on disk). rsync from a clean zip would still leave those
# backslash-named files in place. --clean ensures the new extraction
# is the ONLY source of truth.
& az webapp deploy `
    --resource-group $ResourceGroup `
    --name $WebApp `
    --src-path $ZipPath `
    --type zip `
    --clean true `
    --async true `
    --output none
if ($LASTEXITCODE -ne 0) { Write-Host "FATAL: az webapp deploy upload failed." -ForegroundColor Red; exit 1 }

# Poll for deployment completion. Each tick: list deployments, find
# the most recent (by start_time), check status. status: 4 = success,
# 3 = failed, anything else = in progress.
Write-Host "Upload accepted. Polling for deployment status (max 8 min)..." -ForegroundColor Cyan
$deadline = (Get-Date).AddMinutes(8)
$lastStatus = ""
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 12
    $deps = & az webapp log deployment list --name $WebApp --resource-group $ResourceGroup --output json 2>$null | ConvertFrom-Json
    if (-not $deps -or $deps.Count -eq 0) { continue }
    # Sort by start_time descending; take the latest. The CLI doesn't
    # guarantee order, so do it explicitly.
    $latest = $deps | Sort-Object -Property start_time -Descending | Select-Object -First 1
    $s = [int]$latest.status
    if ($s -ne $lastStatus) {
        $label = "in progress"
        if ($s -eq 4) { $label = "SUCCESS" }
        elseif ($s -eq 3) { $label = "FAILED" }
        Write-Host "  status=$s ($label)" -ForegroundColor Cyan
        $lastStatus = $s
    }
    if ($s -eq 4) { Write-Host "Deployment succeeded." -ForegroundColor Green; break }
    if ($s -eq 3) {
        Write-Host "FATAL: deployment failed at Azure side. Check $($latest.log_url)" -ForegroundColor Red
        exit 1
    }
}
if ($lastStatus -ne 4) {
    Write-Host "FATAL: deployment did not complete within 8 min - check Azure portal." -ForegroundColor Red
    exit 1
}

# Set startup command. App Service runs whatever this is at container
# boot. The previous startup ran `prisma db push` on every boot to
# sync schema, which forced us to ship the 50MB Prisma CLI in the
# bundle. Schema migration is now run out-of-band (locally against
# Neon, or via a one-shot job in CI), so the boot path is just `node
# dist/index.js`. Saves both startup time and zip weight.
Write-Host "`nSetting startup command..." -ForegroundColor Green
# Invoke our shipped startup.sh rather than `node dist/index.js`
# directly. The script restores node_modules if Oryx's auto-wrapper
# corrupted it (see step 4.6 for the dance details). Even if Oryx's
# manifest skip kicks in correctly, the bash invocation is harmless.
& az webapp config set `
    --resource-group $ResourceGroup `
    --name $WebApp `
    --startup-file "bash /home/site/wwwroot/startup.sh" `
    --output none
if ($LASTEXITCODE -ne 0) { Write-Host "FATAL: az webapp config set failed." -ForegroundColor Red; exit 1 }

Write-Host "`n=================================================================" -ForegroundColor Magenta
Write-Host " BACKEND DEPLOY COMPLETE" -ForegroundColor Magenta
Write-Host "=================================================================" -ForegroundColor Magenta
Write-Host ""
Write-Host "Backend URL:  $WebAppUrl"
Write-Host "Health check: $WebAppUrl/api/health"
Write-Host ""
Write-Host "Stream logs with:"
Write-Host "  az webapp log tail --resource-group $ResourceGroup --name $WebApp"
