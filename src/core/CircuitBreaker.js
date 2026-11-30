/**
 * @file src/core/CircuitBreaker.js
 * @module core/CircuitBreaker
 *
 * Circuit Breaker para operações externas/instáveis.
 * Estados: CLOSED -> OPEN -> HALF_OPEN -> CLOSED.
 */

import { bus } from './EventBus.js'
import { EVENTS } from '../constants.js'
import { ViewerError, ErrorCategory } from '../utils/errors.js'

export const CircuitState = Object.freeze({
  CLOSED: 'CLOSED',
  OPEN: 'OPEN',
  HALF_OPEN: 'HALF_OPEN',
})

export class CircuitBreaker {
  /**
   * @param {object} [options] Opções.
   * @param {string} [options.name='default'] Identificador do circuito.
   * @param {number} [options.failureThreshold=5] Falhas consecutivas para abrir.
   * @param {number} [options.resetTimeoutMs=30000] Tempo em OPEN antes de testar HALF_OPEN.
   * @param {(error: unknown) => boolean} [options.shouldCountFailure] Filtro opcional de falhas.
   */
  constructor({
    name = 'default',
    failureThreshold = 5,
    resetTimeoutMs = 30000,
    shouldCountFailure = () => true,
  } = {}) {
    this.name = name
    this.failureThreshold = Math.max(1, failureThreshold)
    this.resetTimeoutMs = Math.max(50, resetTimeoutMs)
    this.shouldCountFailure = shouldCountFailure

    this.state = CircuitState.CLOSED
    this.failures = 0
    this.successes = 0
    this.openedAt = 0
    this.halfOpenBusy = false
  }

  /**
   * Executa uma função protegida pelo circuit breaker.
   * @template T
   * @param {() => Promise<T>|T} fn Operação.
   * @returns {Promise<T>}
   */
  async execute(fn) {
    if (this.state === CircuitState.OPEN) {
      if (Date.now() - this.openedAt >= this.resetTimeoutMs) {
        this.#setState(CircuitState.HALF_OPEN)
      } else {
        throw new ViewerError(
          ErrorCategory.NETWORK,
          `circuit breaker "${this.name}" aberto — aguardando recuperação`
        )
      }
    }

    if (this.state === CircuitState.HALF_OPEN) {
      if (this.halfOpenBusy) {
        throw new ViewerError(
          ErrorCategory.NETWORK,
          `circuit breaker "${this.name}" em teste (half-open)`
        )
      }
      this.halfOpenBusy = true
    }

    try {
      const res = await fn()
      this.recordSuccess()
      return res
    } catch (error) {
      if (this.shouldCountFailure(error)) {
        this.recordFailure()
      }
      throw error
    } finally {
      this.halfOpenBusy = false
    }
  }

  recordSuccess() {
    this.failures = 0
    this.successes += 1
    if (this.state !== CircuitState.CLOSED) {
      this.#setState(CircuitState.CLOSED)
    }
  }

  recordFailure() {
    this.failures += 1
    if (this.state === CircuitState.HALF_OPEN || this.failures >= this.failureThreshold) {
      this.openedAt = Date.now()
      this.#setState(CircuitState.OPEN)
    }
  }

  reset() {
    this.failures = 0
    this.openedAt = 0
    this.halfOpenBusy = false
    this.#setState(CircuitState.CLOSED)
  }

  getStatus() {
    return {
      name: this.name,
      state: this.state,
      failures: this.failures,
      successes: this.successes,
      openedAt: this.openedAt,
    }
  }

  #setState(next) {
    if (this.state === next) return
    this.state = next
    bus.emit(EVENTS.CIRCUIT_STATE, this.getStatus())
  }
}
