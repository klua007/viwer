#!/usr/bin/env bash
#
# teardown.sh — Encerramento seguro do Viewer / Session Doctor.
#
# O que ele faz:
#   1. Para e remove os processos do viewer / session-doctor (pm2 ou node direto).
#   2. Apaga artefatos de sessão e credenciais LOCAIS (pastas de auth, creds.json,
#      store.json, session.zip, .trash, .env, viewer.config.json com o número).
#   3. Avisa sobre arquivos de credencial que possam estar rastreados no git.
#   4. Imprime o checklist manual de revogação no WhatsApp (não automatizável).
#
# O que ele NÃO faz (por segurança):
#   - Não toca em nada fora do diretório alvo (--dir).
#   - Não apaga .git, código-fonte ou arquivos fora da lista de artefatos.
#   - Não desconecta as sessões do lado do WhatsApp (isso exige o app — ver checklist).
#
# Uso:
#   ./teardown.sh                 # usa o diretório atual, pede confirmação
#   ./teardown.sh --dir /caminho  # encerra a instalação em /caminho
#   ./teardown.sh --dry-run       # só mostra o que seria feito
#   ./teardown.sh --yes           # não pede confirmação (para uso em script)
#
set -euo pipefail

TARGET="$PWD"
DRY_RUN=0
YES=0

usage() {
  sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)     TARGET="${2:?--dir exige um caminho}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --yes|-y)  YES=1; shift ;;
    --help|-h) usage 0 ;;
    *) echo "Opção desconhecida: $1" >&2; usage 1 ;;
  esac
done

if ! TARGET="$(cd -- "$TARGET" && pwd)"; then
  echo "Diretório inválido: $TARGET" >&2
  exit 1
fi

if [[ "$TARGET" == "/" || "$TARGET" == "$HOME" ]]; then
  echo "Recusado: --dir não pode ser a raiz nem o home inteiro ($TARGET)." >&2
  exit 1
fi

say()  { printf '%s\n' "$*"; }
info() { printf '  \033[36m→\033[0m %s\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '  \033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }

say ""
say "=== Encerramento do Viewer / Session Doctor ==="
say "Alvo: $TARGET"
[[ "$DRY_RUN" -eq 1 ]] && say "(modo --dry-run: nada será alterado)"
say ""

# ---------------------------------------------------------------------------
# Confirmação
# ---------------------------------------------------------------------------
if [[ "$YES" -eq 0 && "$DRY_RUN" -eq 0 ]]; then
  if [[ ! -t 0 ]]; then
    die "Sem terminal interativo. Rode com --yes para confirmar, ou --dry-run para simular."
  fi
  read -r -p "Isto vai PARAR os processos do bot e APAGAR os artefatos de sessão acima. Continuar? [s/N] " reply
  case "$reply" in
    [sS]|[sS]im) ;;
    *) die "Abortado pelo usuário." ;;
  esac
fi

run() { # run <cmd...> — respeita --dry-run
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '  (dry-run) '; printf '%q ' "$@"; printf '\n'
  else
    "$@"
  fi
}

# ---------------------------------------------------------------------------
# 1) Parar processos
# ---------------------------------------------------------------------------
say "[1/4] Parando processos do viewer / session-doctor"

PIDS=""
if command -v pm2 >/dev/null 2>&1; then
  PM2_NAMES="$(pm2 jlist 2>/dev/null | grep -oE '"name":"[^"]+"' | cut -d'"' -f4 | grep -iE 'viewer|viwer|session-doctor|whatsapp|baileys' || true)"
  if [[ -n "$PM2_NAMES" ]]; then
    while IFS= read -r name; do
      [[ -z "$name" ]] && continue
      info "pm2: parando e removendo processo '$name'"
      run pm2 stop "$name" >/dev/null 2>&1 || true
      run pm2 delete "$name" >/dev/null 2>&1 || true
    done <<< "$PM2_NAMES"
    ok "processos pm2 tratados"
  else
    info "nenhum processo pm2 com nome de viewer/session-doctor encontrado"
  fi
else
  info "pm2 não encontrado; verificando processos node soltos"
fi

if command -v pgrep >/dev/null 2>&1; then
  PIDS="$(pgrep -af -i 'viewer|session-doctor|baileys' | grep -v -E "teardown\.sh|pgrep" | awk '{print $1}' || true)"
  if [[ -n "$PIDS" ]]; then
    while IFS= read -r pid; do
      [[ -z "$pid" ]] && continue
      # nunca matar processos do próprio script ou do shell atual
      if [[ "$pid" == "$$" || "$pid" == "$PPID" ]]; then continue; fi
      info "enviando SIGTERM para PID $pid ($(ps -p "$pid" -o args= 2>/dev/null | head -c 80 || echo '?'))"
      run kill "$pid" 2>/dev/null || true
    done <<< "$PIDS"
    ok "processos soltos sinalizados"
  else
    info "nenhum processo solto correspondente encontrado"
  fi
fi

# ---------------------------------------------------------------------------
# 2) Remover artefatos de sessão / credenciais
# ---------------------------------------------------------------------------
say "[2/4] Removendo artefatos de sessão e credenciais em $TARGET"

ARTIFACT_NAMES=(auth_info_baileys baileys_auth creds.json store.json session.zip .trash viewer.config.json .env)
SEARCH_ROOTS=("$TARGET" "$TARGET/session-doctor" "$TARGET/viewer" "$TARGET/bot")

REMOVED=0
HANDLED_FILE="$(mktemp)"
trap 'rm -f "$HANDLED_FILE"' EXIT

remove_path() { # remove_path <caminho> — idempotente dentro de uma execução
  local p="$1"
  if grep -qxF -- "$p" "$HANDLED_FILE" 2>/dev/null; then
    return 1
  fi
  if [[ -e "$p" || -L "$p" ]]; then
    info "removendo: $p"
    printf '%s\n' "$p" >> "$HANDLED_FILE"
    run rm -rf -- "$p"
    return 0
  fi
  return 1
}
for root in "${SEARCH_ROOTS[@]}"; do
  [[ -d "$root" ]] || continue
  for name in "${ARTIFACT_NAMES[@]}"; do
    if remove_path "$root/$name"; then REMOVED=$((REMOVED + 1)); fi
  done
done

# Arquivos *.creds.json e diretórios de auth em qualquer profundidade (<= 4),
# sem atravessar .git nem node_modules.
while IFS= read -r found; do
  [[ -z "$found" ]] && continue
  if remove_path "$found"; then REMOVED=$((REMOVED + 1)); fi
done < <(find "$TARGET" -maxdepth 4 \( -name .git -o -name node_modules \) -prune -o \
         \( -name '*.creds.json' -o -type d -name auth_info_baileys -o -type d -name baileys_auth \) -print 2>/dev/null || true)

# sqlite/db de dados do bot (se existirem)
while IFS= read -r found; do
  [[ -z "$found" ]] && continue
  if remove_path "$found"; then REMOVED=$((REMOVED + 1)); fi
done < <(find "$TARGET" -maxdepth 2 \( -name .git -o -name node_modules \) -prune -o \
         \( -name '*.sqlite' -o -name '*.sqlite3' -o -name '*.db' \) -print 2>/dev/null || true)

if [[ "$REMOVED" -gt 0 ]]; then
  ok "$REMOVED artefato(s) tratado(s)"
else
  info "nenhum artefato encontrado (nada a remover)"
fi

# ---------------------------------------------------------------------------
# 3) Checagem de credenciais rastreadas no git (somente leitura)
# ---------------------------------------------------------------------------
say "[3/4] Verificando credenciais rastreadas no git"

if git -C "$TARGET" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  TRACKED="$(git -C "$TARGET" ls-files | grep -E '(^|/)(creds\.json|.*\.creds\.json|store\.json|session\.zip|viewer\.config\.json|\.env)$|auth_info_baileys/|baileys_auth/' || true)"
  if [[ -n "$TRACKED" ]]; then
    warn "Arquivos de credencial TRACKEADOS no git (remova com 'git rm --cached' e troque as credenciais; o histórico continua contendo-os):"
    printf '%s\n' "$TRACKED" | sed 's/^/      /'
    warn "Considere reescrever o histórico (git filter-repo) ou invalidar as sessões (próxima etapa)."
  else
    ok "nenhum arquivo de credencial trackeado pelo git"
  fi
else
  info "$TARGET não é um repositório git — verificação ignorada"
fi

# ---------------------------------------------------------------------------
# 4) Checklist manual (não automatizável)
# ---------------------------------------------------------------------------
say "[4/4] Revogação no WhatsApp — faça no app (não tem como automatizar)"
cat <<'EOF'

  1. Abra o WhatsApp no celular do número que deve ser desconectado.
  2. Configurações → Aparelhos conectados (Linked devices).
  3. Toque em cada aparelho listado (viewer/session-doctor/dispositivos
     baileys) → Desconectar. Ou use "Desconectar todos os dispositivos".
  4. Confirme que os sockets "main" e "breach" sumiram da lista.
  5. Só então considere o número livre para outro uso.

  Observação: apagar os arquivos locais NÃO desconecta as sessões já
  autenticadas do lado do WhatsApp — a etapa 2–4 é obrigatória.
EOF

say ""
DONE_MSG="Encerramento concluído"
[[ "$DRY_RUN" -eq 1 ]] && DONE_MSG="Encerramento simulado (dry-run, nada alterado)"
ok "$DONE_MSG para $TARGET"
say "Próximos passos: fechar PRs/branches do bot no GitHub e rotacionar qualquer"
say "credencial que tenha ido para o histórico do git."
