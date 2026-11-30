/**
 * @file src/supervisor/Heartbeat.js
 * @module supervisor/Heartbeat
 *
 * Sistema de Heartbeat e Health Check:
 * - Executado periodicamente dentro do processo principal do Viewer.
 * - Mede latência do Event Loop, memória RSS/Heap, estado dos módulos,
 *   banco de dados e máquina de estados da conexão.
 * - Avaliado pelo Supervisor sem confundir reconexão de rede do WhatsApp
 *   com travamento ou crash do processo Node.js.
 */

import fs from 'node:fs'
import path from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { bus } from '../core/EventBus.js'
import { CONNECTION_STATES, EVENTS, ROOT_DIR } from '../constants.js'
import { diskSpace } from '../utils/fs.js'

export const HealthState = Object.freeze({
  HEALTHY: 'HEALTHY',
  DEGRADED: 'DEGRADED',
  UNHEALTHY: 'UNHEALTHY',
})

/**
 * Lê o último arquivo `heartbeat.json` gravado no runtimeDir.
 * @param {string} file Caminho do arquivo.
 * @returns {object|null}
 */
export function readHeartbeatFile(file) {
  try {
    if (!fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Avalia a saúde operacional do processo principal com base no heartbeat.
 * IMPORTANTE: desconexão temporária do WhatsApp NÃO marca o processo como UNHEALTHY.
 *
 * @param {object|null} hb Último heartbeat recebido.
 * @param {object} thresholds Limites configuráveis.
 * @param {number} [now=Date.now()] Timestamp atual.
 * @returns {{ status: string, reasons: string[], permanentFailure: boolean, category: string|null, ageMs: number|null }}
 */
export function evaluateHealth(hb, thresholds = {}, now = Date.now()) {
  const timeoutMs = Number(thresholds.heartbeatTimeoutMs ?? 45_000)
  const maxMemoryMB = Number(thresholds.maxMemoryMB ?? 450)
  const maxLagMs = Number(thresholds.maxEventLoopLagMs ?? 5000)
  const minDiskMB = Number(thresholds.minDiskMB ?? 20)

  if (!hb || !Number.isFinite(hb.ts)) {
    return {
      status: HealthState.UNHEALTHY,
      reasons: ['heartbeat ausente'],
      permanentFailure: false,
      category: 'UNRESPONSIVE',
      ageMs: null,
    }
  }

  const ageMs = Math.max(0, now - hb.ts)
  if (ageMs > timeoutMs) {
    return {
      status: HealthState.UNHEALTHY,
      reasons: [`heartbeat expirado há ${Math.round(ageMs / 1000)}s (limite ${Math.round(timeoutMs / 1000)}s)`],
      permanentFailure: false,
      category: 'EVENT_LOOP_BLOCKED',
      ageMs,
    }
  }

  // Falha permanente de sessão: não é crash nem deve gerar restart loop
  if (
    hb.connection?.machineState === CONNECTION_STATES.SESSION_INVALID ||
    hb.connection?.machineState === CONNECTION_STATES.AUTHENTICATION_REQUIRED
  ) {
    return {
      status: HealthState.DEGRADED,
      reasons: ['sessão WhatsApp invalidada — pareamento autorizado necessário'],
      permanentFailure: true,
      category: 'SESSION_INVALID',
      ageMs,
    }
  }

  const unhealthyReasons = []
  let category = null

  if (Number.isFinite(hb.eventLoopLagMs) && hb.eventLoopLagMs > maxLagMs) {
    unhealthyReasons.push(`event loop bloqueado (${Math.round(hb.eventLoopLagMs)}ms > ${maxLagMs}ms)`)
    category = 'EVENT_LOOP_BLOCKED'
  }

  if (Number.isFinite(hb.rssMB) && hb.rssMB > maxMemoryMB) {
    unhealthyReasons.push(`consumo excessivo de RAM (${hb.rssMB} MB > ${maxMemoryMB} MB)`)
    category = category ?? 'OUT_OF_MEMORY'
  }

  if (hb.db?.ok === false) {
    unhealthyReasons.push('banco de dados inacessível ou corrompido')
    category = category ?? 'FATAL_ERROR'
  }

  if (Number.isFinite(hb.diskFreeBytes) && hb.diskFreeBytes < minDiskMB * 1024 * 1024) {
    unhealthyReasons.push(`espaço em disco crítico (${Math.round(hb.diskFreeBytes / (1024 * 1024))} MB livres)`)
    category = category ?? 'STORAGE_ERROR'
  }

  // Verifica módulos críticos falhos
  if (hb.lifecycle && typeof hb.lifecycle === 'object') {
    for (const [modName, info] of Object.entries(hb.lifecycle)) {
      if (info?.critical && info?.status === 'failed') {
        unhealthyReasons.push(`módulo crítico falhou: ${modName}`)
        category = category ?? 'FATAL_ERROR'
      }
    }
  }

  if (unhealthyReasons.length > 0) {
    return {
      status: HealthState.UNHEALTHY,
      reasons: unhealthyReasons,
      permanentFailure: false,
      category,
      ageMs,
    }
  }

  // Desconexão temporária do WA é DEGRADED (informativo), nunca UNHEALTHY
  const connState = hb.connection?.machineState
  if (
    connState === CONNECTION_STATES.RECONNECTING ||
    connState === CONNECTION_STATES.DISCONNECTED
  ) {
    return {
      status: HealthState.DEGRADED,
      reasons: ['WhatsApp desconectado (Connection Engine recuperando)'],
      permanentFailure: false,
      category: null,
      ageMs,
    }
  }

  return {
    status: HealthState.HEALTHY,
    reasons: [],
    permanentFailure: false,
    category: null,
    ageMs,
  }
}

export class HeartbeatEmitter {
  /**
   * @param {object} deps
   * @param {string} deps.file Caminho do `heartbeat.json`.
   * @param {number} [deps.intervalMs=10000] Intervalo de emissão.
   * @param {() => object} deps.collectProvider Coleta snapshot do estado atual.
   */
  constructor({ file, intervalMs = 10_000, collectProvider }) {
    this.file = path.resolve(file)
    this.intervalMs = Math.max(250, intervalMs)
    this.collectProvider = collectProvider
    this.timer = null
    this.eld = null
    this.diskFreeBytes = null
    this.lastDiskCheck = 0
  }

  start() {
    if (this.timer) return
    try {
      this.eld = monitorEventLoopDelay({ resolution: 20 })
      this.eld.enable()
    } catch {
      this.eld = null
    }

    this.#emitOnce()
    this.timer = setInterval(() => this.#emitOnce(), this.intervalMs)
    this.timer.unref()
  }

  #emitOnce() {
    const now = Date.now()
    if (now - this.lastDiskCheck > 30_000) {
      this.lastDiskCheck = now
      void diskSpace(ROOT_DIR)
        .then((res) => {
          if (res?.free != null) this.diskFreeBytes = res.free
        })
        .catch(() => {})
    }

    let lagMs = 0
    if (this.eld) {
      lagMs = Math.round((this.eld.mean || 0) / 1e6)
      this.eld.reset()
    }

    const mem = process.memoryUsage()
    const extra = this.collectProvider ? this.collectProvider() : {}
    const payload = {
      pid: process.pid,
      ts: now,
      at: new Date(now).toISOString(),
      uptimeMs: Math.round(process.uptime() * 1000),
      eventLoopLagMs: lagMs,
      rssMB: Math.round(mem.rss / (1024 * 1024)),
      heapUsedMB: Math.round(mem.heapUsed / (1024 * 1024)),
      diskFreeBytes: this.diskFreeBytes,
      ...extra,
    }

    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const tmp = `${this.file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(payload) + '\n', { mode: 0o600 })
      fs.renameSync(tmp, this.file)
    } catch {
      /* erro de escrita não derruba o bot */
    }

    if (typeof process.send === 'function') {
      try {
        process.send({ type: 'heartbeat', data: payload })
      } catch {
        /* canal IPC fechado */
      }
    }

    bus.emit(EVENTS.SUPERVISOR_HEARTBEAT, payload)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    try {
      this.eld?.disable()
    } catch {
      /* ignora */
    }
    this.eld = null
  }
}
