/**
 * @file src/core/Lifecycle.js
 * @module core/Lifecycle
 *
 * Gerenciador de ciclo de vida do Viewer (Core V2).
 *
 * - Inicialização ordenada por etapas.
 * - Isolamento de módulos não-críticos (falha em módulo opcional não derruba o sistema).
 * - Encerramento seguro em ordem reversa com timeout garantido.
 * - Rastreamento de estado operacional por módulo (para Dashboard e /health).
 */

import { bus } from './EventBus.js'
import { EVENTS } from '../constants.js'
import { createLogger } from '../logger/index.js'

const log = createLogger('CICLO')

export const ModuleStatus = Object.freeze({
  REGISTERED: 'REGISTERED',
  READY: 'READY',
  RUNNING: 'RUNNING',
  DEGRADED: 'DEGRADED',
  STOPPED: 'STOPPED',
  FAILED: 'FAILED',
})

export class LifecycleManager {
  constructor() {
    /** @type {Array<{name: string, critical: boolean, status: string, error: string|null, init?: Function, start?: Function, stop?: Function, health?: Function}>} */
    this.modules = []
    this.phase = 'IDLE'
    this.stopping = false
  }

  /**
   * Registra um módulo no ciclo de vida.
   * @param {string} name Nome do módulo.
   * @param {object} spec Ciclo do módulo.
   * @param {boolean} [spec.critical=true] Se `false`, falhas isolam o módulo sem abortar o boot.
   * @param {() => Promise<void>|void} [spec.init]
   * @param {() => Promise<void>|void} [spec.start]
   * @param {() => Promise<void>|void} [spec.stop]
   * @param {() => object} [spec.health]
   */
  register(name, { critical = true, init, start, stop, health } = {}) {
    const entry = {
      name,
      critical,
      status: ModuleStatus.REGISTERED,
      error: null,
      init,
      start,
      stop,
      health,
    }
    this.modules.push(entry)
    return entry
  }

  async initAll() {
    this.phase = 'INITIALIZING'
    for (const mod of this.modules) {
      if (!mod.init) {
        this.#setStatus(mod, ModuleStatus.READY)
        continue
      }
      try {
        await mod.init()
        this.#setStatus(mod, ModuleStatus.READY)
      } catch (error) {
        mod.error = error?.message ?? String(error)
        this.#setStatus(mod, ModuleStatus.FAILED)
        if (mod.critical) throw error
        log.warn(`módulo opcional "${mod.name}" falhou na inicialização (isolado): ${mod.error}`)
      }
    }
  }

  async startAll() {
    this.phase = 'RUNNING'
    for (const mod of this.modules) {
      if (mod.status === ModuleStatus.FAILED) continue
      if (!mod.start) {
        this.#setStatus(mod, ModuleStatus.RUNNING)
        continue
      }
      try {
        await mod.start()
        this.#setStatus(mod, ModuleStatus.RUNNING)
      } catch (error) {
        mod.error = error?.message ?? String(error)
        this.#setStatus(mod, mod.critical ? ModuleStatus.FAILED : ModuleStatus.DEGRADED)
        if (mod.critical) throw error
        log.warn(`módulo opcional "${mod.name}" falhou ao iniciar (isolado): ${mod.error}`)
      }
    }
  }

  /**
   * Encerra módulos em ordem reversa com timeout por módulo.
   * @param {number} [perModuleTimeoutMs=5000]
   */
  async stopAll(perModuleTimeoutMs = 5000) {
    if (this.stopping) return
    this.stopping = true
    this.phase = 'STOPPING'

    for (const mod of [...this.modules].reverse()) {
      if (!mod.stop) {
        this.#setStatus(mod, ModuleStatus.STOPPED)
        continue
      }
      let timer = null
      try {
        await Promise.race([
          Promise.resolve(mod.stop()),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('timeout ao encerrar módulo')), perModuleTimeoutMs)
            timer.unref?.()
          }),
        ])
        this.#setStatus(mod, ModuleStatus.STOPPED)
      } catch (error) {
        mod.error = error?.message ?? String(error)
        log.warn(`erro ao encerrar "${mod.name}": ${mod.error}`)
        this.#setStatus(mod, ModuleStatus.STOPPED)
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    this.phase = 'STOPPED'
  }

  /** @returns {Record<string, {status: string, critical: boolean, error: string|null, detail?: object}>} */
  getStatuses() {
    const out = {}
    for (const mod of this.modules) {
      let detail = undefined
      if (typeof mod.health === 'function') {
        try {
          detail = mod.health()
        } catch {
          /* ignore */
        }
      }
      out[mod.name] = {
        status: mod.status,
        critical: mod.critical,
        error: mod.error,
        ...(detail ? { detail } : {}),
      }
    }
    return out
  }

  #setStatus(mod, status) {
    mod.status = status
    bus.emit(EVENTS.MODULE_STATE, { name: mod.name, status, error: mod.error })
  }
}
