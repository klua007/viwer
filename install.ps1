# ─────────────────────────────────────────────────────────────
# Viewer V2 — Instalador oficial (Windows PowerShell)
# Uso: .\install.ps1
# ─────────────────────────────────────────────────────────────
$ErrorActionPreference = "Stop"
Set-Location -Path $PSScriptRoot

Write-Host "[VIEWER] Verificando ambiente..." -ForegroundColor Cyan
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "Node.js não encontrado. Instale o Node.js LTS 20+: https://nodejs.org/"
  exit 1
}

$nodeMajor = [int](node -e "process.stdout.write(String(process.versions.node.split('.')[0]))")
if ($nodeMajor -lt 20) {
  Write-Error "Node.js v$nodeMajor detectado. Versão mínima exigida: v20."
  exit 1
}

Write-Host "[VIEWER] Instalando dependências..." -ForegroundColor Cyan
if (Test-Path "package-lock.json") {
  npm ci --no-audit --no-fund
} else {
  npm install --no-audit --no-fund
}

if (Test-Path "session-doctor\package.json") {
  Push-Location "session-doctor"
  try {
    if (Test-Path "package-lock.json") {
      npm ci --no-audit --no-fund
    } else {
      npm install --no-audit --no-fund
    }
  } finally {
    Pop-Location
  }
}

foreach ($dir in @("session", "data", "logs", "backups", "tmp", "plugins")) {
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
}

if (-not (Test-Path "viewer.config.json") -and (Test-Path "viewer.config.sample.json")) {
  Copy-Item "viewer.config.sample.json" "viewer.config.json"
  Write-Host "[VIEWER] viewer.config.json criado a partir de viewer.config.sample.json" -ForegroundColor Green
}

Write-Host "[VIEWER] Executando diagnóstico inicial..." -ForegroundColor Cyan
node scripts/doctor.js --fix --offline

Write-Host "[VIEWER] Instalação concluída! Inicie com: npm start" -ForegroundColor Green
