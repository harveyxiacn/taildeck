$ErrorActionPreference = 'Stop'

$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
Push-Location $RepoDir
try {
    Write-Host "==> Checking Node.js..."
    node -v

    Write-Host "==> Installing dependencies & building TailDeck..."
    npm install --no-audit --no-fund
    npm run build

    $BinDir = Join-Path $env:USERPROFILE ".local\bin"
    New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
    $Shim = Join-Path $BinDir "taildeck.cmd"
    $Cli = Join-Path $RepoDir "server\dist\cli.js"
    Set-Content -Path $Shim -Value "@echo off`r`nnode `"$Cli`" %*`r`n" -Encoding ASCII

    Write-Host ""
    Write-Host "Installed CLI: $Shim"
    Write-Host "Run now:       node `"$Cli`" start"
    Write-Host "Auto-start:    node `"$Cli`" service install"
}
finally {
    Pop-Location
}
