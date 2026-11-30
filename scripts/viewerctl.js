#!/usr/bin/env node
/**
 * @file scripts/viewerctl.js
 * CLI oficial de gerenciamento do serviço 24/7 do Viewer V2 (`./viewerctl`).
 */

import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ROOT_DIR, APP_VERSION } from '../src/constants.js'
import { loadConfig } from '../src/config/Config.js'
import { configureLogger } from '../src/logger/index.js'
import { InstanceLock } from '../src/supervisor/InstanceLock.js'
import { evaluateHealth, readHeartbeatFile } from '../src/supervisor/Heartbeat.js'
import { readRecoveryHistory, readSupervisorStatus } from '../src/supervisor/Diagnostics.js'
import {
  diagnoseTermuxEnvironment,
  disableTermuxBoot,
  enableTermuxBoot,
  installTermuxService,
  isTermuxEnvironment,
  resolveTermuxPaths,
  uninstallTermuxService,
} from '../src/supervisor/TermuxService.js'
import { DoctorService } from '../src/doctor/DoctorService.js'
import { cleanupTempFiles } from '../src/utils/fs.js'
import { cleanupOrphanSaveTemps, diagnoseStorage } from '../src/viewer/storage.js'
import { formatUptime } from '../src/utils/time.js'
import { box, formatBytes } from '../src/utils/text.js'

configureLogger({ level: 'silent', fileEnabled: false, dir: 'logs', maxFileSizeMB: 1, maxFiles: 1 })

const args = process.argv.slice(2)
const command = (args[0] || 'status').toLowerCase()

function getPaths(config) {
  const runtimeDir = config.resolvePath(config.get('supervisor.runtimeDir') || 'data/runtime')
  const logsDir = config.resolvePath(config.get('logs.dir') || 'logs')
  return {
    runtimeDir,
    logsDir,
    supLock: new InstanceLock({
      lockFile: path.join(runtimeDir, 'supervisor.pid'),
      role: 'supervisor',
      expectedHints: ['supervisor.js'],
    }),
    viewerLock: new InstanceLock({
      lockFile: path.join(runtimeDir, 'viewer.pid'),
      role: 'viewer',
      expectedHints: ['index.js'],
    }),
    statusFile: path.join(runtimeDir, 'supervisor-status.json'),
    heartbeatFile: path.join(runtimeDir, 'heartbeat.json'),
    historyFile: path.join(runtimeDir, 'recovery-history.json'),
    supLogFile: path.join(logsDir, 'supervisor.log'),
    appLogFile: path.join(logsDir, 'viewer.log'),
  }
}

async function waitUntil(fn, timeoutMs = 6000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true
    await new Promise((r) => setTimeout(r, 200))
  }
  return false
}

async function cmdStart(config, paths) {
  const supState = paths.supLock.inspect()
  const viewerState = paths.viewerLock.inspect()
  if (supState.alive || viewerState.alive) {
    const pid = supState.alive ? supState.data.pid : viewerState.data.pid
    process.stdout.write(`[viewerctl] Viewer já está ativo (PID ${pid}). Use \`./viewerctl status\`.\n`)
    return 0
  }

  const termuxPaths = resolveTermuxPaths()
  if (isTermuxEnvironment() && fs.existsSync(termuxPaths.runFile)) {
    try {
      execFileSync('sv', ['up', 'viewer'], { stdio: 'inherit', timeout: 5000 })
      process.stdout.write('[viewerctl] Serviço termux-services (sv up viewer) iniciado.\n')
      return 0
    } catch {
      /* fallback para supervisor daemon direto */
    }
  }

  fs.mkdirSync(paths.logsDir, { recursive: true })
  const child = spawn(process.execPath, [path.join(ROOT_DIR, 'scripts', 'supervisor.js'), '--daemon'], {
    cwd: ROOT_DIR,
    detached: true,
    stdio: 'ignore',
  })
  child.unref()

  const ok = await waitUntil(() => paths.supLock.inspect().alive, 5000)
  if (ok) {
    const lock = paths.supLock.inspect()
    process.stdout.write(
      `[viewerctl] Supervisor iniciado em segundo plano (PID ${lock.data?.pid ?? child.pid}).\n`
    )
    return 0
  }
  process.stderr.write('[viewerctl] Falha ao confirmar inicialização do Supervisor. Verifique logs/supervisor.log.\n')
  return 1
}

async function cmdStop(config, paths) {
  const termuxPaths = resolveTermuxPaths()
  if (isTermuxEnvironment() && fs.existsSync(termuxPaths.runFile)) {
    try {
      execFileSync('sv', ['down', 'viewer'], { stdio: 'ignore', timeout: 5000 })
    } catch {
      /* ignora */
    }
  }

  const sup = paths.supLock.inspect()
  const viewer = paths.viewerLock.inspect()
  if (!sup.alive && !viewer.alive) {
    if (sup.stale) paths.supLock.release()
    if (viewer.stale) paths.viewerLock.release()
    process.stdout.write('[viewerctl] Nenhum processo do Viewer em execução.\n')
    return 0
  }

  const targetPid = sup.alive ? sup.data.pid : viewer.data.pid
  try {
    process.kill(targetPid, 'SIGTERM')
  } catch {
    /* já encerrou */
  }

  const stopped = await waitUntil(() => !paths.supLock.inspect().alive && !paths.viewerLock.inspect().alive, 5000)
  if (!stopped) {
    for (const lock of [paths.supLock, paths.viewerLock]) {
      const info = lock.inspect()
      if (info.alive && info.data?.pid) {
        try {
          process.kill(info.data.pid, 'SIGKILL')
        } catch {
          /* ignora */
        }
      }
      lock.release()
    }
  }
  process.stdout.write(`[viewerctl] Serviço encerrado com segurança (PID ${targetPid}).\n`)
  return 0
}

function cmdStatus(config, paths) {
  const supLock = paths.supLock.inspect()
  const viewerLock = paths.viewerLock.inspect()
  const status = readSupervisorStatus(paths.statusFile)
  const hb = readHeartbeatFile(paths.heartbeatFile)
  const diag = diagnoseTermuxEnvironment({
    wakeLockConfigured: Boolean(config.get('supervisor.wakeLock')),
    autoStartConfigured: Boolean(config.get('supervisor.autoStart')),
  })

  const health = hb
    ? evaluateHealth(hb, config.get('supervisor'))
    : { status: viewerLock.alive ? 'STARTING' : 'STOPPED', reasons: [] }

  const waState = hb?.connection?.machineState ?? 'UNKNOWN'
  const lines = [
    `SUPERVISOR       ${supLock.alive ? 'ONLINE' : 'OFFLINE'}`,
    `PROCESS          ${viewerLock.alive ? 'RUNNING' : 'STOPPED'}`,
    `WHATSAPP         ${waState}`,
    `HEALTH           ${health.status}`,
    `PID              ${viewerLock.data?.pid ?? supLock.data?.pid ?? '—'}`,
    `UPTIME           ${hb?.uptimeMs ? formatUptime(hb.uptimeMs) : '—'}`,
    `RESTARTS         ${status?.totalRestarts ?? 0}`,
    `LAST RECOVERY    ${status?.lastRecoveryReason ?? 'nenhuma'}`,
    `WATCHDOG         ${config.get('supervisor.watchdogEnabled') ? 'ACTIVE' : 'DISABLED'}`,
    `AUTOSTART        ${config.get('supervisor.autoStart') ? 'ENABLED' : 'DISABLED'}`,
    `WAKE LOCK        ${status?.wakeLockActive ? 'ACTIVE' : config.get('supervisor.wakeLock') ? 'CONFIGURED' : 'OFF'}`,
    `TERMUX SERVICE   ${diag.serviceInstalled ? 'INSTALLED' : 'NOT_INSTALLED'}`,
  ]
  process.stdout.write('\n' + box(`VIEWER SUPERVISOR v${APP_VERSION}`, lines, 54).join('\n') + '\n\n')
  return 0
}

function cmdLogs(paths) {
  const linesArg = args.find((a) => a.startsWith('--lines='))
  const count = Math.max(5, Number(linesArg?.split('=')[1] ?? 40))
  const onlyApp = args.includes('--app')
  const file = onlyApp ? paths.appLogFile : fs.existsSync(paths.supLogFile) ? paths.supLogFile : paths.appLogFile

  if (!fs.existsSync(file)) {
    process.stdout.write(`[viewerctl] Nenhum arquivo de log encontrado em ${file}.\n`)
    return 0
  }
  const content = fs.readFileSync(file, 'utf8').trim().split('\n')
  process.stdout.write(content.slice(-count).join('\n') + '\n')
  return 0
}

function cmdHealth(config, paths) {
  const hb = readHeartbeatFile(paths.heartbeatFile)
  const supLock = paths.supLock.inspect()
  const viewerLock = paths.viewerLock.inspect()
  const health = evaluateHealth(hb, config.get('supervisor'))
  const termux = diagnoseTermuxEnvironment({
    wakeLockConfigured: Boolean(config.get('supervisor.wakeLock')),
    autoStartConfigured: Boolean(config.get('supervisor.autoStart')),
  })
  const history = readRecoveryHistory(paths.historyFile, 5)

  process.stdout.write('\n=== HEALTH CHECK VIEWER V2 ===\n')
  process.stdout.write(`Supervisor ativo : ${supLock.alive ? `sim (PID ${supLock.data.pid})` : 'não'}\n`)
  process.stdout.write(`Processo ativo   : ${viewerLock.alive ? `sim (PID ${viewerLock.data.pid})` : 'não'}\n`)
  process.stdout.write(`Estado de saúde  : ${health.status}\n`)
  if (health.reasons.length) {
    process.stdout.write(`Motivos          : ${health.reasons.join('; ')}\n`)
  }
  if (hb) {
    process.stdout.write(`Event loop lag   : ${hb.eventLoopLagMs}ms\n`)
    process.stdout.write(`Memória RSS      : ${hb.rssMB} MB\n`)
    process.stdout.write(`Conexão WA       : ${hb.connection?.machineState ?? 'desconhecida'}\n`)
  }
  if (termux.warnings.length) {
    process.stdout.write('\n--- Diagnóstico de Energia / Termux ---\n')
    for (const w of termux.warnings) {
      process.stdout.write(`⚠ [${w.code}] ${w.message}\n  ↳ ${w.action}\n`)
    }
  }
  if (history.length) {
    process.stdout.write('\n--- Últimas Recuperações ---\n')
    for (const item of history) {
      process.stdout.write(`• ${item.at} [${item.category}] (${item.action}) ${item.summary}\n`)
    }
  }
  process.stdout.write('\n')
  return health.status === 'UNHEALTHY' && viewerLock.alive ? 1 : 0
}

async function cmdEnable(config) {
  config.set('supervisor.autoStart', true)
  await config.save()
  const res = enableTermuxBoot({ wakeLock: Boolean(config.get('supervisor.wakeLock')) })
  process.stdout.write(`[viewerctl] Inicialização automática habilitada (${res.bootScript}).\n`)
  return 0
}

async function cmdDisable(config) {
  config.set('supervisor.autoStart', false)
  await config.save()
  const res = disableTermuxBoot()
  process.stdout.write(`[viewerctl] Inicialização automática desabilitada (${res.bootScript} removido).\n`)
  return 0
}

async function cmdInstallService(config) {
  const res = installTermuxService()
  process.stdout.write(`[viewerctl] Serviço runit instalado em: ${res.serviceRoot}\n`)
  if (args.includes('--autostart')) {
    await cmdEnable(config)
  }
  if (!res.svAvailable) {
    process.stdout.write('[viewerctl] Aviso: comando `sv` não encontrado (instale `termux-services` no Termux; fora do Termux use `./viewerctl start`).\n')
  }
  return 0
}

function cmdUninstallService() {
  const res = uninstallTermuxService()
  process.stdout.write(`[viewerctl] Serviço removido (${res.serviceRoot}). Sessão, banco e config foram preservados.\n`)
  return 0
}

async function cmdRepair(config, paths) {
  process.stdout.write('[viewerctl] Executando reparo seguro e diagnóstico...\n')
  const sup = paths.supLock.inspect()
  const viewer = paths.viewerLock.inspect()
  if (sup.stale) {
    paths.supLock.release()
    process.stdout.write('[viewerctl] Lock obsoleto do supervisor removido.\n')
  }
  if (viewer.stale) {
    paths.viewerLock.release()
    process.stdout.write('[viewerctl] Lock obsoleto do Viewer removido.\n')
  }
  const removedTmp = await cleanupTempFiles(config.resolvePath(config.get('media.tempDir')), 0)
  if (removedTmp > 0) {
    process.stdout.write(`[viewerctl] ${removedTmp} arquivo(s) temporário(s) limpo(s).\n`)
  }
  const removedPartial = await cleanupOrphanSaveTemps(
    config.resolvePath(config.get('media.saveDir') || 'media/saved')
  )
  if (removedPartial > 0) {
    process.stdout.write(`[viewerctl] ${removedPartial} arquivo(s) parcial(is) .tmp removido(s).\n`)
  }
  const doctor = new DoctorService({ fix: true, json: false, offline: true })
  return doctor.run()
}

async function cmdStorage(config) {
  const targetDir = config.resolvePath(config.get('media.saveDir') || 'media/saved')
  const minMB = Number(config.get('media.minFreeSpaceMB') ?? 25)
  const diag = await diagnoseStorage(targetDir, { testWrite: true, minFreeSpaceMB: minMB })
  process.stdout.write('\n=== DIAGNÓSTICO DE ARMAZENAMENTO ===\n')
  process.stdout.write(`Estado           : ${diag.state}\n`)
  process.stdout.write(`Destino          : ${diag.resolvedDir ?? targetDir}\n`)
  process.stdout.write(`Tipo (Termux)    : ${diag.location?.kind ?? 'local'}\n`)
  process.stdout.write(`Obs.             : ${diag.location?.hint ?? '—'}\n`)
  process.stdout.write(
    `Espaço livre     : ${diag.freeBytes != null ? formatBytes(diag.freeBytes) : 'indisponível'}\n`
  )
  process.stdout.write(`Teste R/W+SHA256 : ${diag.writeTestPassed ? 'APROVADO' : 'FALHOU'}\n`)
  if (diag.error) process.stdout.write(`Erro             : ${diag.error}\n`)
  if (diag.suggestion) process.stdout.write(`Correção         : ${diag.suggestion}\n`)
  process.stdout.write('\n')
  return diag.ok ? 0 : 1
}

function printHelp() {
  process.stdout.write(`
Viewer V2 — Gerenciador de Serviço 24/7 (viewerctl)

Uso: ./viewerctl <comando> [opções]

Comandos:
  start               Inicia o Viewer sob supervisão em segundo plano
  stop                Encerra o supervisor e o Viewer com segurança
  restart             Reinicia o serviço
  status              Exibe painel de status do supervisor e processo
  logs [--lines=N]    Exibe logs do supervisor (--app para logs do núcleo)
  health              Verifica heartbeat, recursos e energia do Android/Termux
  enable              Habilita autostart no boot (Termux:Boot)
  disable             Desabilita autostart no boot
  install-service     Instala estrutura runit ($PREFIX/var/service/viewer)
  uninstall-service   Remove o serviço runit preservando sessão e dados
  repair              Limpa locks obsoletos/temporários e roda Doctor --fix
  storage             Testa criação, gravação, validação SHA-256 e remoção de mídia
`)
}

const config = await loadConfig()
const paths = getPaths(config)

let code = 0
switch (command) {
  case 'start':
    code = await cmdStart(config, paths)
    break
  case 'stop':
    code = await cmdStop(config, paths)
    break
  case 'restart':
    await cmdStop(config, paths)
    code = await cmdStart(config, paths)
    break
  case 'status':
    code = cmdStatus(config, paths)
    break
  case 'logs':
    code = cmdLogs(paths)
    break
  case 'health':
    code = cmdHealth(config, paths)
    break
  case 'enable':
    code = await cmdEnable(config)
    break
  case 'disable':
    code = await cmdDisable(config)
    break
  case 'install-service':
    code = await cmdInstallService(config)
    break
  case 'uninstall-service':
    code = cmdUninstallService()
    break
  case 'repair':
    code = await cmdRepair(config, paths)
    break
  case 'storage':
    code = await cmdStorage(config)
    break
  default:
    printHelp()
    code = command === 'help' || command === '--help' ? 0 : 1
}

process.exit(code)
