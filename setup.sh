#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────
# Viewer V2 — Configuração inicial assistida
# Uso: ./setup.sh [--profile=balanced|low-resource|performance|debug] [--theme=void-purple] [--lang=pt-BR|en]
# ─────────────────────────────────────────────────────────────
set -euo pipefail
cd "$(dirname "$0")"

PROFILE="${1:-balanced}"
THEME="${2:-void-purple}"
LANG_CODE="${3:-pt-BR}"

for arg in "$@"; do
  case "$arg" in
    --profile=*) PROFILE="${arg#*=}" ;;
    --theme=*)   THEME="${arg#*=}" ;;
    --lang=*)    LANG_CODE="${arg#*=}" ;;
  esac
done

node -e "
import('./src/config/Config.js').then(async ({ loadConfig }) => {
  const cfg = await loadConfig();
  cfg.applyProfile('${PROFILE}');
  cfg.set('viewer.theme', '${THEME}');
  cfg.set('viewer.language', '${LANG_CODE}');
  await cfg.save();
  console.log('[VIEWER] Setup salvo: profile=' + cfg.get('viewer.profile') + ', theme=' + cfg.get('viewer.theme') + ', language=' + cfg.get('viewer.language'));
});
"
