#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────
# Viewer V2 — Instalador oficial (Linux / macOS / Termux)
# Uso: ./install.sh [--with-doctor]
# ─────────────────────────────────────────────────────────────
set -euo pipefail
cd "$(dirname "$0")"

echo "[VIEWER] Verificando ambiente..."
if ! command -v node >/dev/null 2>&1; then
  echo "[VIEWER] Erro: Node.js não encontrado. Instale o Node.js LTS 22.19+ ou 24."
  echo "  • Termux: pkg install nodejs-lts git"
  echo "  • Linux : https://nodejs.org/"
  exit 1
fi

if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)'; then
  echo "[VIEWER] Erro: Node.js $(node -v) detectado. Versão mínima exigida: v22.19.0."
  exit 1
fi

echo "[VIEWER] Instalando dependências principais..."
if [ -f package-lock.json ]; then
  npm ci --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi

if [ -d session-doctor ] && [ -f session-doctor/package.json ]; then
  echo "[VIEWER] Instalando dependências do Session Doctor PRO..."
  if [ -f session-doctor/package-lock.json ]; then
    (cd session-doctor && npm ci --no-audit --no-fund)
  else
    (cd session-doctor && npm install --no-audit --no-fund)
  fi
fi

mkdir -p session data logs backups tmp plugins
chmod 700 session data logs 2>/dev/null || true

if [ ! -f viewer.config.json ] && [ -f viewer.config.sample.json ]; then
  cp viewer.config.sample.json viewer.config.json
  chmod 600 viewer.config.json 2>/dev/null || true
  echo "[VIEWER] viewer.config.json criado a partir de viewer.config.sample.json"
fi

echo "[VIEWER] Executando diagnóstico inicial..."
node scripts/doctor.js --fix --offline || true

echo "[VIEWER] Instalação concluída! Inicie com: ./start.sh (ou npm start)"
