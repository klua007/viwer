/**
 * @file src/supervisor/InstanceLock.js
 * @module supervisor/InstanceLock
 *
 * Controle de instância única com validação real de PID e limpeza de locks obsoletos.
 * Nunca confia apenas na existência do arquivo `.pid`: valida se o processo está vivo
 * e corresponde ao binário/script esperado quando `/proc` está disponível.
 */

import fs from 'node:fs'
import path from 'node:path'

/** Verifica se um PID está ativo e pertence ao mesmo usuário. */
export function isPidAlive(pid) {
  const num = Number(pid)
  if (!Number.isInteger(num) || num <= 0) return false
  try {
    process.kill(num, 0)
    return true
  } catch {
    // ESRCH (inexistente) ou EPERM (outro usuário/UID no Android) não pertencem ao Viewer
    return false
  }
}

/**
 * Lê a linha de comando em `/proc/<pid>/cmdline` (Linux/Android/Termux).
 * @param {number} pid
 * @returns {string|null}
 */
export function readPidCommandLine(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    return raw.replace(/\0+/g, ' ').trim()
  } catch {
    return null
  }
}

/**
 * Valida se o PID pertence ao Viewer/Supervisor (quando `/proc` está disponível).
 * @param {number} pid
 * @param {string[]|null} [expectedHints]
 * @returns {boolean}
 */
export function isMatchingProcess(pid, expectedHints = ['node']) {
  if (!isPidAlive(pid)) return false
  if (!expectedHints || expectedHints.length === 0) return true
  const hasProc = fs.existsSync('/proc/self/cmdline')
  const cmdline = readPidCommandLine(pid)
  if (!cmdline) {
    // Em Linux/Android/Termux com /proc ativo, processo do mesmo usuário sem cmdline legível é inválido/encerrado
    return !hasProc
  }
  const lower = cmdline.toLowerCase()
  return expectedHints.some((hint) => lower.includes(String(hint).toLowerCase()))
}

export class InstanceLock {
  /**
   * @param {object} options
   * @param {string} options.lockFile Caminho do arquivo `.pid`/`.lock`.
   * @param {string} [options.role='viewer'] Papel (`viewer` | `supervisor`).
   * @param {string[]} [options.expectedHints=['node']] Trechos esperados no cmdline.
   */
  constructor({ lockFile, role = 'viewer', expectedHints = ['node'] }) {
    this.lockFile = path.resolve(lockFile)
    this.role = role
    this.expectedHints = expectedHints
    this.acquired = false
  }

  /**
   * Inspeciona o estado do lock sem modificá-lo.
   * @returns {{ exists: boolean, alive: boolean, stale: boolean, corrupt: boolean, data: object|null }}
   */
  inspect() {
    if (!fs.existsSync(this.lockFile)) {
      return { exists: false, alive: false, stale: false, corrupt: false, data: null }
    }
    try {
      const raw = fs.readFileSync(this.lockFile, 'utf8')
      const data = JSON.parse(raw)
      const pid = Number(data?.pid)
      if (!Number.isInteger(pid) || pid <= 0) {
        return { exists: true, alive: false, stale: true, corrupt: true, data: null }
      }
      if (pid === process.pid) {
        return { exists: true, alive: true, stale: false, corrupt: false, data }
      }
      const alive = isMatchingProcess(pid, this.expectedHints)
      const cmdline = alive ? readPidCommandLine(pid) : null
      return {
        exists: true,
        alive,
        stale: !alive,
        corrupt: false,
        cmdline,
        data,
      }
    } catch {
      return { exists: true, alive: false, stale: true, corrupt: true, data: null }
    }
  }

  /**
   * Tenta adquirir o lock. Remove automaticamente locks obsoletos/corrompidos.
   * @param {object} [meta] Metadados extras.
   * @returns {{ acquired: boolean, staleCleaned: boolean, holder: object|null }}
   */
  acquire(meta = {}) {
    fs.mkdirSync(path.dirname(this.lockFile), { recursive: true })
    let staleCleaned = false
    const status = this.inspect()

    if (status.exists) {
      if (status.alive && status.data?.pid !== process.pid) {
        return {
          acquired: false,
          staleCleaned: false,
          holder: { ...status.data, cmdline: status.cmdline ?? null },
        }
      }
      if (status.stale || status.corrupt) {
        this.#removeFileSilently()
        staleCleaned = true
      }
    }

    const payload = {
      pid: process.pid,
      role: this.role,
      startedAt: new Date().toISOString(),
      cwd: process.cwd(),
      ...meta,
    }

    const tmp = `${this.lockFile}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, this.lockFile)
    this.acquired = true
    return { acquired: true, staleCleaned, holder: payload }
  }

  /** Libera o lock somente se pertencer ao processo atual. */
  release() {
    if (!this.acquired && !fs.existsSync(this.lockFile)) return false
    const status = this.inspect()
    if (status.exists && status.data?.pid && status.data.pid !== process.pid && status.alive) {
      return false
    }
    this.#removeFileSilently()
    this.acquired = false
    return true
  }

  #removeFileSilently() {
    try {
      fs.rmSync(this.lockFile, { force: true })
    } catch {
      /* ignora */
    }
  }
}
