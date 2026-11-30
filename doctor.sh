#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────
# Viewer V2 — Sistema oficial de diagnóstico (Doctor V3)
# Uso: ./doctor.sh [--fix] [--diagnose-only] [--json] [--offline]
# ─────────────────────────────────────────────────────────────
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[VIEWER] Node.js não encontrado. Instale o Node.js LTS (20+)."
  exit 1
fi

exec node scripts/doctor.js "$@"
