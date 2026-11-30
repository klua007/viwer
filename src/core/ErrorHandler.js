/**
 * @file src/core/ErrorHandler.js
 * @module core/ErrorHandler
 *
 * Tratamento centralizado de erros (Core V2).
 * Distingue falhas recuperáveis (contidas com registro e isolamento)
 * de erros fatais (que exigem encerramento controlado).
 */

import { bus } from './EventBus.js'
import { EVENTS } from '../constants.js'
import { createLogger } from '../logger/index.js'
import { classifyError, describeError } from '../utils/errors.js'

const log = createLogger('ERROS')

const FATAL_CODES = new Set([
  'ERR_CRYPTO_INVALID_KEYLEN',
  'ERR_OUT_OF_MEMORY',
  'ENOSPC',
  'EACCES',
  'EPERM',
])

/**
 * Avalia se um erro compromete a integridade do processo e exige parada controlada.
 * @param {unknown} error Erro capturado.
 * @returns {boolean}
 */
export function isFatalError(error) {
  if (!error) return false
  if (error?.fatal === true) return true
  if (typeof error?.code === 'string' && FATAL_CODES.has(error.code)) return true
  const msg = String(error?.message ?? '').toLowerCase()
  return msg.includes('out of memory') || msg.includes('fatal')
}

export class ErrorHandler {
  /**
   * @param {object} [options] Opções.
   * @param {(reason: string) => Promise<void>} [options.onFatal] Callback de shutdown controlado.
   */
  constructor({ onFatal = null } = {}) {
    this.onFatal = onFatal
    this.counts = { recoverable: 0, fatal: 0 }
    this.recent = []
  }

  /**
   * Trata um erro de forma centralizada.
   * @param {unknown} error Erro capturado.
   * @param {string} [source='core'] Módulo/origem.
   * @returns {{ fatal: boolean, category: string, summary: string }}
   */
  handle(error, source = 'core') {
    const fatal = isFatalError(error)
    const category = classifyError(error)
    const summary = describeError(error)
    const entry = {
      at: new Date().toISOString(),
      source,
      fatal,
      category,
      summary,
    }
    this.recent.push(entry)
    if (this.recent.length > 50) this.recent.shift()

    if (fatal) {
      this.counts.fatal += 1
      log.error(`ERRO FATAL em [${source}]: ${summary}`)
      bus.emit(EVENTS.FATAL_ERROR, entry)
      if (this.onFatal) {
        void Promise.resolve(this.onFatal(`erro fatal em ${source}`)).catch(() => {})
      }
    } else {
      this.counts.recoverable += 1
      log.warn(`erro recuperável contido em [${source}]: ${summary}`)
      bus.emit(EVENTS.INTERNAL_ERROR, { event: source, error })
    }
    return { fatal, category, summary }
  }

  getSummary() {
    return { ...this.counts, recent: [...this.recent] }
  }
}
