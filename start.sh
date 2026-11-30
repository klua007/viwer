#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────
# Viewer V2 — Inicialização segura
# Uso: ./start.sh [--supervised]
# ─────────────────────────────────────────────────────────────
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[VIEWER] Node.js não encontrado. Instale o Node.js LTS (20+)."
  exit 1
fi

NODE_MAJOR=$(node -e "process.stdout.write(String(process.versions.node.split('.')[0]))")
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "[VIEWER] Node.js v$NODE_MAJOR detectado (mínimo v20)."
  exit 1
fi

if [ "${1:-}" = "--supervised" ]; then
  shift
  exec node scripts/supervisor.js "$@"
fi

exec node index.js "$@"
