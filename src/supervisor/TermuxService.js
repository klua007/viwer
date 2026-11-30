/**
 * @file src/supervisor/TermuxService.js
 * @module supervisor/TermuxService
 *
 * Integração nativa com Termux Services (`runit`), `Termux:Boot` e
 * diagnóstico de gerenciamento de energia / bateria do Android.
 *
 * Estrutura runit compatível com `termux-services`:
 *   $PREFIX/var/service/viewer/
 *     ├── run
 *     └── log/
 *         └── run
 *
 * Estrutura Termux:Boot (somente quando habilitada pelo usuário):
 *   ~/.termux/boot/viewer-start.sh
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ROOT_DIR } from '../constants.js'

export function isTermuxEnvironment(env = process.env) {
  return Boolean(env.PREFIX?.includes('com.termux')) || process.platform === 'android'
}

export function commandExists(cmd) {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore', timeout: 2000 })
    return true
  } catch {
    return false
  }
}

export function resolveTermuxPaths({ prefix = process.env.PREFIX, home = os.homedir() } = {}) {
  const effectivePrefix = prefix || '/data/data/com.termux/files/usr'
  const serviceRoot = path.join(effectivePrefix, 'var', 'service', 'viewer')
  const bootDir = path.join(home, '.termux', 'boot')
  const bootScript = path.join(bootDir, 'viewer-start.sh')
  return {
    prefix: effectivePrefix,
    serviceRoot,
    runFile: path.join(serviceRoot, 'run'),
    logDir: path.join(serviceRoot, 'log'),
    logRunFile: path.join(serviceRoot, 'log', 'run'),
    svLogDir: path.join(effectivePrefix, 'var', 'log', 'sv', 'viewer'),
    bootDir,
    bootScript,
  }
}

/** Gera conteúdo do script `run` para `runit` / `termux-services`. */
export function buildRunitRunScript({ projectDir = ROOT_DIR, nodeBin = process.execPath } = {}) {
  return `#!/data/data/com.termux/files/usr/bin/sh
# Serviço Viewer V2 gerenciado por runit (termux-services)
exec 2>&1

PROJECT_DIR="${projectDir}"
NODE_BIN="${nodeBin}"
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node || true)"
fi

if [ -z "$NODE_BIN" ] || [ ! -d "$PROJECT_DIR" ]; then
  echo "[VIEWER-SERVICE] Node.js ou diretório do projeto ausente"
  sleep 5
  exit 1
fi

cd "$PROJECT_DIR" || exit 1
export VIEWER_SERVICE=1
exec "$NODE_BIN" scripts/supervisor.js --service
`
}

/** Gera conteúdo do script `log/run` para `svlogd` no `termux-services`. */
export function buildRunitLogScript({ svLogDir } = {}) {
  return `#!/data/data/com.termux/files/usr/bin/sh
mkdir -p "${svLogDir}"
exec svlogd -tt "${svLogDir}"
`
}

/** Gera script de inicialização automática para o app `Termux:Boot`. */
export function buildTermuxBootScript({
  projectDir = ROOT_DIR,
  wakeLock = false,
  useService = true,
} = {}) {
  const wakeLine = wakeLock ? 'command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock' : '# wake-lock opcional desativado'
  return `#!/data/data/com.termux/files/usr/bin/sh
# Inicialização automática do Viewer V2 via Termux:Boot
${wakeLine}

PROJECT_DIR="${projectDir}"
if [ ! -d "$PROJECT_DIR" ]; then
  exit 0
fi

if ${useService ? 'true' : 'false'} && command -v sv >/dev/null 2>&1 && [ -d "$PREFIX/var/service/viewer" ]; then
  sv up viewer >/dev/null 2>&1 || true
else
  cd "$PROJECT_DIR" && nohup node scripts/supervisor.js --daemon >/dev/null 2>&1 &
fi
`
}

/** Instala a estrutura de serviço compatível com `termux-services` (runit). */
export function installTermuxService({
  prefix = process.env.PREFIX,
  home = os.homedir(),
  projectDir = ROOT_DIR,
  nodeBin = process.execPath,
} = {}) {
  const paths = resolveTermuxPaths({ prefix, home })
  fs.mkdirSync(paths.logDir, { recursive: true })
  fs.mkdirSync(paths.svLogDir, { recursive: true })

  fs.writeFileSync(paths.runFile, buildRunitRunScript({ projectDir, nodeBin }), { mode: 0o755 })
  fs.writeFileSync(paths.logRunFile, buildRunitLogScript({ svLogDir: paths.svLogDir }), { mode: 0o755 })
  fs.chmodSync(paths.runFile, 0o755)
  fs.chmodSync(paths.logRunFile, 0o755)

  return {
    installed: true,
    ...paths,
    svAvailable: commandExists('sv'),
  }
}

/** Remove o serviço `viewer` do diretório `runit` (sem apagar sessão/dados do Viewer). */
export function uninstallTermuxService({ prefix = process.env.PREFIX, home = os.homedir() } = {}) {
  const paths = resolveTermuxPaths({ prefix, home })
  if (commandExists('sv') && fs.existsSync(paths.serviceRoot)) {
    try {
      execFileSync('sv', ['down', 'viewer'], { stdio: 'ignore', timeout: 4000 })
    } catch {
      /* ignora */
    }
  }
  fs.rmSync(paths.serviceRoot, { recursive: true, force: true })
  fs.rmSync(paths.bootScript, { force: true })
  return { uninstalled: true, serviceRoot: paths.serviceRoot }
}

/** Habilita inicialização automática via Termux:Boot (somente sob pedido do usuário). */
export function enableTermuxBoot({
  prefix = process.env.PREFIX,
  home = os.homedir(),
  projectDir = ROOT_DIR,
  wakeLock = false,
} = {}) {
  const paths = resolveTermuxPaths({ prefix, home })
  fs.mkdirSync(paths.bootDir, { recursive: true })
  fs.writeFileSync(
    paths.bootScript,
    buildTermuxBootScript({
      projectDir,
      wakeLock,
      useService: fs.existsSync(paths.serviceRoot),
    }),
    { mode: 0o755 }
  )
  fs.chmodSync(paths.bootScript, 0o755)
  return { enabled: true, bootScript: paths.bootScript }
}

/** Desabilita inicialização automática no Termux:Boot. */
export function disableTermuxBoot({ prefix = process.env.PREFIX, home = os.homedir() } = {}) {
  const paths = resolveTermuxPaths({ prefix, home })
  fs.rmSync(paths.bootScript, { force: true })
  return { enabled: false, bootScript: paths.bootScript }
}

/**
 * Diagnostica ambiente Termux, `termux-services`, `Termux:Boot`, Wake Lock
 * e limitações conhecidas de gerenciamento de bateria do Android.
 */
export function diagnoseTermuxEnvironment({
  prefix = process.env.PREFIX,
  home = os.homedir(),
  wakeLockConfigured = false,
  autoStartConfigured = false,
} = {}) {
  const isTermux = isTermuxEnvironment()
  const paths = resolveTermuxPaths({ prefix, home })
  const hasSv = commandExists('sv')
  const hasTermuxServicesDir = fs.existsSync(path.join(paths.prefix, 'var', 'service'))
  const serviceInstalled = fs.existsSync(paths.runFile)
  const bootInstalled = fs.existsSync(paths.bootScript)
  const hasWakeLockBin = commandExists('termux-wake-lock')
  const warnings = []

  if (isTermux) {
    if (!hasSv || !hasTermuxServicesDir) {
      warnings.push({
        code: 'TERMUX_SERVICES_MISSING',
        message: 'pacote termux-services não detectado ($PREFIX/var/service ou comando sv ausente)',
        action: 'Execute: pkg install termux-services && reinicie o app Termux',
      })
    }
    if (!hasWakeLockBin) {
      warnings.push({
        code: 'TERMUX_API_WAKELOCK_MISSING',
        message: 'termux-wake-lock não encontrado — o Android pode suspender o CPU com a tela apagada',
        action: 'Adquira Wake Lock pela notificação do Termux ou instale termux-api',
      })
    } else if (!wakeLockConfigured) {
      warnings.push({
        code: 'WAKELOCK_DISABLED',
        message: 'Wake Lock desativado na configuração (supervisor.wakeLock=false)',
        action: 'Para execução 24/7 com menor risco de suspensão, ative supervisor.wakeLock=true',
      })
    }
    if (autoStartConfigured && !bootInstalled) {
      warnings.push({
        code: 'TERMUX_BOOT_SCRIPT_MISSING',
        message: 'supervisor.autoStart=true, mas ~/.termux/boot/viewer-start.sh não está instalado',
        action: 'Execute: ./viewerctl enable',
      })
    }
    warnings.push({
      code: 'ANDROID_BATTERY_OPTIMIZATION',
      message: 'Android pode encerrar processos em segundo plano se a otimização de bateria estiver ativa',
      action: 'Configurações do Android → Apps → Termux → Bateria → "Sem restrições" (Unrestricted)',
    })
  } else {
    if (!wakeLockConfigured) {
      warnings.push({
        code: 'NON_TERMUX_ENV',
        message: 'Ambiente Linux/Desktop padrão (não Termux) — modo supervisor direto ativo',
        action: 'Use ./viewerctl start para rodar com watchdog em segundo plano',
      })
    }
  }

  return {
    isTermux,
    hasSv,
    hasTermuxServicesDir,
    serviceInstalled,
    bootInstalled,
    hasWakeLockBin,
    wakeLockConfigured,
    autoStartConfigured,
    paths,
    warnings,
  }
}
