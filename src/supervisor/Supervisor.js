/**
 * @file src/supervisor/Supervisor.js
 * @module supervisor/Supervisor
 *
 * SUPERVISOR & WATCHDOG INDEPENDENTE (24/7)
 *
 * - Executa o Viewer como processo filho isolado (`--supervised`).
 * - Sobrevive a crashes, bloqueios de event loop, excesso de RAM e encerramentos inesperados.
 * - Reinicialização com backoff exponencial + jitter e janela anti-loop.
 * - Reseta contador de falhas após período estável (`stableResetAfterMs`).
 * - Detecta falhas permanentes (sessão invalidada, config/dependência quebrada)
 *   e interrompe reinícios agressivos preservando dados e credenciais.
 * - Grava logs rotacionados próprios (`logs/supervisor.log`) sem expor segredos.
 */

import { fork, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ROOT_DIR } from '../constants.js'
import { RotatingWriter } from '../logger/RotatingWriter.js'
import { sanitizeLogText } from '../logger/index.js'
import { formatClock } from '../utils/time.js'
import { InstanceLock } from './InstanceLock.js'
import { evaluateHealth, HealthState, readHeartbeatFile } from './Heartbeat.js'
import {
  classifyFailure,
  FailureCategory,
  recordRecoveryReport,
  writeSupervisorStatus,
} from './Diagnostics.js'

/** Calcula o atraso de reinicialização com backoff exponencial e jitter opcional. */
export function computeBackoffDelay(
  attempt,
  {
    baseRestartDelayMs = 3000,
    maxRestartDelayMs = 60000,
    restartBackoffMultiplier = 2,
    restartJitter = true,
  } = {}
) {
  const exp = Math.max(0, Number(attempt) - 1)
  const raw = Math.min(maxRestartDelayMs, baseRestartDelayMs * Math.pow(restartBackoffMultiplier, exp))
  if (!restartJitter) return Math.round(raw)
  // Jitter ±20% limitado ao teto máximo
  const factor = 0.8 + Math.random() * 0.4
  return Math.min(maxRestartDelayMs, Math.round(raw * factor))
}

/** Controla orçamento de reinícios dentro de uma janela deslizante para evitar loops. */
export class RestartBudget {
  constructor({ maxRestartsPerWindow = 10, restartWindowMs = 600000 } = {}) {
    this.maxRestartsPerWindow = Math.max(1, maxRestartsPerWindow)
    this.restartWindowMs = Math.max(1000, restartWindowMs)
    this.timestamps = []
  }

  canRestart(now = Date.now()) {
    this.#prune(now)
    return this.timestamps.length < this.maxRestartsPerWindow
  }

  record(now = Date.now()) {
    this.#prune(now)
    this.timestamps.push(now)
  }

  remaining(now = Date.now()) {
    this.#prune(now)
    return Math.max(0, this.maxRestartsPerWindow - this.timestamps.length)
  }

  #prune(now) {
    const cutoff = now - this.restartWindowMs
    while (this.timestamps.length > 0 && this.timestamps[0] < cutoff) {
      this.timestamps.shift()
    }
  }
}

export class Supervisor {
  /**
   * @param {object} options
   * @param {object} options.config Configuração (`supervisor.*` + `logs.*`).
   * @param {string} [options.entryScript] Script filho (padrão: `index.js`).
   * @param {string[]} [options.entryArgs=['--supervised']] Argumentos do filho.
   * @param {string} [options.runtimeDir] Diretório de estado runtime.
   * @param {string} [options.logsDir] Diretório de logs.
   * @param {boolean} [options.consoleOutput=true] Ecoar logs em stdout/stderr.
   * @param {number} [options.watchdogPollMs] Intervalo do watchdog (padrão: metade do heartbeat).
   */
  constructor({
    config,
    entryScript = path.join(ROOT_DIR, 'index.js'),
    entryArgs = ['--supervised'],
    runtimeDir = null,
    logsDir = null,
    consoleOutput = true,
    watchdogPollMs = null,
  }) {
    this.config = config
    this.supCfg = config.get('supervisor') ?? {}
    this.entryScript = path.resolve(entryScript)
    this.entryArgs = entryArgs
    this.runtimeDir = path.resolve(
      runtimeDir || config.resolvePath(this.supCfg.runtimeDir || 'data/runtime')
    )
    this.logsDir = path.resolve(logsDir || config.resolvePath(config.get('logs.dir') || 'logs'))
    this.consoleOutput = consoleOutput
    this.watchdogPollMs =
      watchdogPollMs ?? Math.max(300, Math.min(5000, Math.floor((this.supCfg.heartbeatIntervalMs ?? 10000) / 2)))

    this.heartbeatFile = path.join(this.runtimeDir, 'heartbeat.json')
    this.statusFile = path.join(this.runtimeDir, 'supervisor-status.json')
    this.historyFile = path.join(this.runtimeDir, 'recovery-history.json')
    this.lock = new InstanceLock({
      lockFile: path.join(this.runtimeDir, 'supervisor.pid'),
      role: 'supervisor',
      expectedHints: ['node', 'supervisor'],
    })

    this.writer = new RotatingWriter({
      dir: this.logsDir,
      baseName: 'supervisor',
      maxBytes: (config.get('logs.maxFileSizeMB') ?? 5) * 1024 * 1024,
      maxFiles: config.get('logs.maxFiles') ?? 5,
      retentionDays: config.get('logs.retentionDays') ?? 14,
    })

    this.budget = new RestartBudget({
      maxRestartsPerWindow: this.supCfg.maxRestartsPerWindow ?? 10,
      restartWindowMs: this.supCfg.restartWindowMs ?? 600000,
    })

    this.startedAt = Date.now()
    this.child = null
    this.childStartedAt = null
    this.lastHeartbeat = null
    this.lastHealth = { status: HealthState.HEALTHY, reasons: [] }
    this.lastStderrLines = []
    this.consecutiveFailures = 0
    this.totalRestarts = 0
    this.lastRecoveryReason = null
    this.lastRecoveryAt = null
    this.state = 'STOPPED'
    this.stopping = false
    this.restartingChild = false
    this.watchdogTimer = null
    this.stableResetTimer = null
    this.restartTimer = null
    this.wakeLockHeld = false
    this.permanentStopReason = null
    this.lastHealthNotice = null
  }

  log(level, message) {
    const safe = sanitizeLogText(message)
    const line = `[${formatClock()}] [SUPERVISOR] [${level.toUpperCase()}] ${safe}`
    this.writer.write(line + '\n')
    if (this.consoleOutput) {
      const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout
      stream.write(line + '\n')
    }
  }

  async start() {
    fs.mkdirSync(this.runtimeDir, { recursive: true })
    const lockRes = this.lock.acquire({ entryScript: this.entryScript })
    if (!lockRes.acquired) {
      throw new Error(
        `Supervisor já está em execução (PID ${lockRes.holder?.pid ?? '?'})`
      )
    }
    if (lockRes.staleCleaned) {
      this.writer.open()
      this.log('warn', 'lock obsoleto do supervisor limpo automaticamente')
    } else {
      this.writer.open()
    }

    this.stopping = false
    this.state = 'STARTING'
    this.#acquireWakeLockIfEnabled()
    this.log('info', 'Supervisor iniciado — preparando monitoramento do Viewer.')

    await this.#spawnChild()

    if (this.supCfg.watchdogEnabled !== false) {
      this.watchdogTimer = setInterval(() => {
        void this.#watchdogTick()
      }, this.watchdogPollMs)
      this.watchdogTimer.unref()
    }

    this.#persistStatus()
  }

  async #spawnChild() {
    if (this.stopping || this.child) return

    // Limpa heartbeat antigo para evitar leitura defasada
    try {
      fs.rmSync(this.heartbeatFile, { force: true })
    } catch {
      /* ignora */
    }
    this.lastHeartbeat = null
    this.lastHealthNotice = null
    this.lastStderrLines = []
    this.childStartedAt = Date.now()
    this.restartingChild = false

    const child = fork(this.entryScript, this.entryArgs, {
      cwd: ROOT_DIR,
      silent: true,
      env: {
        ...process.env,
        VIEWER_SUPERVISED: '1',
        VIEWER_SUPERVISOR_PID: String(process.pid),
      },
    })

    this.child = child
    this.state = 'RUNNING'
    this.log('info', `Viewer iniciado (PID ${child.pid}).`)

    child.stdout?.on('data', (chunk) => {
      if (this.consoleOutput) process.stdout.write(chunk)
    })

    child.stderr?.on('data', (chunk) => {
      const text = String(chunk)
      if (this.consoleOutput) process.stderr.write(chunk)
      for (const line of text.split('\n')) {
        const clean = line.trim()
        if (clean) {
          this.lastStderrLines.push(clean)
          if (this.lastStderrLines.length > 25) this.lastStderrLines.shift()
        }
      }
    })

    child.on('message', (msg) => {
      if (this.child === child && msg?.type === 'heartbeat' && msg.data?.pid === child.pid) {
        this.lastHeartbeat = msg.data
        this.#checkStabilityReset()
        this.#persistStatus()
      }
    })

    child.on('exit', (code, signal) => {
      this.#onChildExit(code, signal)
    })

    this.#armStableResetTimer()
    this.#persistStatus()
  }

  #armStableResetTimer() {
    if (this.stableResetTimer) clearTimeout(this.stableResetTimer)
    const stableMs = Number(this.supCfg.stableResetAfterMs ?? 300000)
    this.stableResetTimer = setTimeout(() => {
      if (this.child && !this.stopping && this.consecutiveFailures > 0) {
        this.consecutiveFailures = 0
        this.log('info', `execução estável confirmada — contador de falhas reiniciado`)
        this.#persistStatus()
      }
    }, stableMs)
    this.stableResetTimer.unref()
  }

  #checkStabilityReset() {
    const stableMs = Number(this.supCfg.stableResetAfterMs ?? 300000)
    if (
      this.childStartedAt &&
      this.consecutiveFailures > 0 &&
      Date.now() - this.childStartedAt >= stableMs
    ) {
      this.consecutiveFailures = 0
      this.log('info', 'período estável atingido — contador de falhas reiniciado')
    }
  }

  async #watchdogTick() {
    if (this.stopping || !this.child || this.restartingChild) return

    const now = Date.now()
    const graceMs = Math.max(1500, this.supCfg.heartbeatIntervalMs ?? 10000) * 2
    const fileHb = readHeartbeatFile(this.heartbeatFile)
    const hb =
      fileHb?.pid === this.child.pid && (!this.lastHeartbeat || fileHb.ts >= this.lastHeartbeat.ts)
        ? fileHb
        : this.lastHeartbeat

    // Durante a janela inicial de boot, aguarda o primeiro heartbeat antes de cobrar
    if (!hb && this.childStartedAt && now - this.childStartedAt < graceMs) {
      return
    }

    const health = evaluateHealth(hb, this.supCfg, now)
    this.lastHealth = health

    const notice = `${health.status}:${health.category ?? ''}:${health.reasons.join('; ')}`
    const changed = notice !== this.lastHealthNotice
    this.lastHealthNotice = notice

    if (health.status === HealthState.HEALTHY) {
      if (this.state === 'PAUSED_PERMANENT_ERROR') {
        this.state = 'RUNNING'
        this.permanentStopReason = null
      }
      if (changed) this.#persistStatus()
      return
    }

    if (health.permanentFailure) {
      this.permanentStopReason = health.reasons.join('; ')
      this.state = 'PAUSED_PERMANENT_ERROR'
      if (changed) {
        this.log('error', `falha permanente detectada: ${this.permanentStopReason}. Reinício automático pausado.`)
        this.#persistStatus()
      }
      return
    }

    if (health.status === HealthState.DEGRADED) {
      if (changed) {
        this.log('warn', health.reasons.join('; '))
        this.#persistStatus()
      }
      return
    }

    // UNHEALTHY -> Diagnóstico e recuperação controlada
    this.log('warn', `processo não saudável: ${health.reasons.join('; ')}`)
    if (this.supCfg.restartOnUnhealthy === false) {
      this.#persistStatus()
      return
    }

    await this.#recoverUnhealthyChild(health)
  }

  async #recoverUnhealthyChild(health) {
    if (this.restartingChild || !this.child) return
    this.restartingChild = true
    this._pendingHealthCategory = health.category
    this.state = 'RECOVERING'
    this.log('info', 'diagnóstico de falha iniciado — encerrando instância travada para recuperação.')

    const target = this.child
    try {
      target.kill('SIGTERM')
    } catch {
      /* ignora */
    }

    // Aguarda encerramento gracioso por até 3s antes de forçar SIGKILL
    const exited = await new Promise((resolve) => {
      if (!target || target.exitCode !== null || target.signalCode !== null) {
        resolve(true)
        return
      }
      const onExit = () => {
        clearTimeout(killTimer)
        resolve(true)
      }
      target.once('exit', onExit)
      const killTimer = setTimeout(() => {
        target.off('exit', onExit)
        try {
          target.kill('SIGKILL')
        } catch {
          /* ignora */
        }
        resolve(false)
      }, 3000)
      killTimer.unref()
    })

    if (!exited) {
      this.log('warn', 'processo não respondeu ao SIGTERM — SIGKILL aplicado')
    }
  }

  #onChildExit(code, signal) {
    const previousPid = this.child?.pid
    this.child = null
    if (this.stableResetTimer) {
      clearTimeout(this.stableResetTimer)
      this.stableResetTimer = null
    }

    const healthCategory = this._pendingHealthCategory ?? null
    this._pendingHealthCategory = null

    const diagnosis = classifyFailure({
      exitCode: code,
      signal,
      healthCategory,
      stderrTail: this.lastStderrLines.join('\n'),
      manualStopRequested: this.stopping,
    })

    if (this.stopping) {
      this.state = 'STOPPED'
      this.log('info', `Viewer (PID ${previousPid}) encerrado com segurança.`)
      recordRecoveryReport(this.historyFile, {
        ...diagnosis,
        action: 'stopped',
        exitCode: code,
        signal,
      })
      this.#persistStatus()
      return
    }

    this.log('warn', `processo encerrado (PID ${previousPid}, code=${code}, signal=${signal ?? 'none'}) — causa: ${diagnosis.category} (${diagnosis.summary})`)

    if (diagnosis.permanent || this.supCfg.restartOnCrash === false) {
      this.state = diagnosis.category === FailureCategory.MANUAL_STOP ? 'STOPPED' : 'PAUSED_PERMANENT_ERROR'
      this.permanentStopReason = diagnosis.permanent ? diagnosis.summary : null
      recordRecoveryReport(this.historyFile, {
        ...diagnosis,
        action: 'halted',
        exitCode: code,
        signal,
        detail: this.lastStderrLines.slice(-3).join(' | '),
      })
      this.log('error', `reinicialização automática interrompida: ${diagnosis.summary}`)
      this.#persistStatus()
      return
    }

    if (!this.budget.canRestart()) {
      this.state = 'CIRCUIT_STOPPED'
      this.permanentStopReason = 'limite de reinicializações na janela excedido'
      recordRecoveryReport(this.historyFile, {
        ...diagnosis,
        action: 'budget-exhausted',
        exitCode: code,
        signal,
      })
      this.log('error', 'limite máximo de reinicializações na janela atingido — verifique os logs antes de reiniciar')
      this.#persistStatus()
      return
    }

    this.consecutiveFailures += 1
    this.totalRestarts += 1
    this.budget.record()
    this.lastRecoveryReason = `${diagnosis.category}: ${diagnosis.summary}`
    this.lastRecoveryAt = new Date().toISOString()

    const delayMs = computeBackoffDelay(this.consecutiveFailures, this.supCfg)
    this.state = 'BACKOFF_WAIT'
    recordRecoveryReport(this.historyFile, {
      ...diagnosis,
      action: 'restart-scheduled',
      attempt: this.consecutiveFailures,
      delayMs,
      exitCode: code,
      signal,
      detail: this.lastStderrLines.slice(-3).join(' | '),
    })

    this.log('info', `reinicialização #${this.consecutiveFailures} agendada em ${(delayMs / 1000).toFixed(1)}s`)
    this.#persistStatus()

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.stopping) {
        this.log('info', 'iniciando nova instância do Viewer...')
        void this.#spawnChild()
      }
    }, delayMs)
    // O timer precisa manter o supervisor vivo quando não há processo filho.
  }

  #acquireWakeLockIfEnabled() {
    if (!this.supCfg.wakeLock) return
    const isTermux = Boolean(process.env.PREFIX?.includes('com.termux'))
    if (!isTermux) return
    try {
      execFileSync('termux-wake-lock', [], { stdio: 'ignore', timeout: 3000 })
      this.wakeLockHeld = true
      this.log('info', 'termux-wake-lock ativado')
    } catch {
      this.wakeLockHeld = false
      this.log('warn', 'termux-wake-lock indisponível — Android pode suspender em segundo plano')
    }
  }

  #releaseWakeLock() {
    if (!this.wakeLockHeld) return
    try {
      execFileSync('termux-wake-unlock', [], { stdio: 'ignore', timeout: 3000 })
    } catch {
      /* ignora */
    }
    this.wakeLockHeld = false
  }

  #persistStatus() {
    writeSupervisorStatus(this.statusFile, this.getStatus())
  }

  getStatus() {
    return {
      supervisorPid: process.pid,
      state: this.state,
      watchdogEnabled: this.supCfg.watchdogEnabled !== false,
      childPid: this.child?.pid ?? null,
      childUptimeMs: this.childStartedAt && this.child ? Date.now() - this.childStartedAt : 0,
      supervisorUptimeMs: Date.now() - this.startedAt,
      totalRestarts: this.totalRestarts,
      consecutiveFailures: this.consecutiveFailures,
      budgetRemaining: this.budget.remaining(),
      lastRecoveryReason: this.lastRecoveryReason,
      lastRecoveryAt: this.lastRecoveryAt,
      permanentStopReason: this.permanentStopReason,
      health: this.lastHealth,
      lastHeartbeat: this.lastHeartbeat,
      wakeLockActive: this.wakeLockHeld,
      autoStartEnabled: Boolean(this.supCfg.autoStart),
      updatedAt: new Date().toISOString(),
    }
  }

  async stop(reason = 'manual') {
    if (this.stopping) return
    this.stopping = true
    this.log('info', `encerrando supervisor (${reason})...`)

    if (this.watchdogTimer) clearInterval(this.watchdogTimer)
    this.watchdogTimer = null
    if (this.stableResetTimer) clearTimeout(this.stableResetTimer)
    this.stableResetTimer = null
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = null

    if (this.child) {
      const target = this.child
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            target.kill('SIGKILL')
          } catch {
            /* ignora */
          }
          resolve()
        }, 5000)
        timer.unref()
        target.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
        try {
          target.kill('SIGTERM')
        } catch {
          clearTimeout(timer)
          resolve()
        }
      })
    }

    this.#releaseWakeLock()
    this.state = 'STOPPED'
    this.#persistStatus()
    this.lock.release()
    this.writer.close()
  }
}
