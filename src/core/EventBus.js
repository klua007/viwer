/**
 * @file src/core/EventBus.js
 * @module core/EventBus
 *
 * Barramento de eventos internos do Viewer (Core V2).
 *
 * - Suporte a handlers síncronos e assíncronos sem rejeições não tratadas.
 * - Contadores de eventos emitidos e erros internos contidos.
 * - Proteção contra vazamento de listeners (`MAX_LISTENERS`).
 */

import { EventEmitter } from 'node:events'
import { EVENTS } from '../constants.js'

/** Limite de listeners por evento antes de avisar (proteção contra leaks). */
const MAX_LISTENERS = 64

class ViewerEventBus extends EventEmitter {
  constructor() {
    super()
    this.setMaxListeners(MAX_LISTENERS)
    this.metrics = { emitted: 0, handlerErrors: 0 }
  }

  /**
   * Emite um evento registrando métrica interna.
   * @param {string|symbol} event Nome do evento.
   * @param {...unknown} args Argumentos.
   * @returns {boolean}
   */
  emit(event, ...args) {
    this.metrics.emitted += 1
    return super.emit(event, ...args)
  }

  /**
   * Registra um listener protegido (síncrono ou assíncrono): exceções ou
   * rejeições dentro de handlers nunca derrubam o Viewer.
   *
   * @param {string} event Nome do evento.
   * @param {Function} handler Função receptora.
   * @returns {Function} Handler registrado (para remoção).
   */
  safeOn(event, handler) {
    const emitError = (error) => {
      this.metrics.handlerErrors += 1
      if (event !== EVENTS.INTERNAL_ERROR) {
        this.emit(EVENTS.INTERNAL_ERROR, { event, error })
      }
    }

    const wrapped = (...args) => {
      try {
        const result = handler(...args)
        if (result && typeof result.then === 'function') {
          result.catch(emitError)
        }
      } catch (error) {
        emitError(error)
      }
    }
    wrapped.__original = handler
    this.on(event, wrapped)
    return wrapped
  }

  /**
   * Registra um listener único protegido.
   * @param {string} event Nome do evento.
   * @param {Function} handler Função receptora.
   * @returns {Function}
   */
  safeOnce(event, handler) {
    const wrapped = this.safeOn(event, (...args) => {
      this.safeOff(event, wrapped)
      return handler(...args)
    })
    return wrapped
  }

  /**
   * Remove um listener registrado via {@link safeOn}.
   * @param {string} event Nome do evento.
   * @param {Function} wrapped Handler retornado por `safeOn`.
   */
  safeOff(event, wrapped) {
    this.off(event, wrapped)
  }

  /**
   * Remove todos os listeners registrados por um módulo.
   * @param {string[]} events Lista de eventos.
   * @param {Function[]} handlers Handlers correspondentes.
   */
  detachAll(events, handlers) {
    events.forEach((event, i) => {
      if (handlers[i]) this.safeOff(event, handlers[i])
    })
  }

  /** @returns {{emitted: number, handlerErrors: number, eventNames: number}} */
  getMetrics() {
    return { ...this.metrics, eventNames: this.eventNames().length }
  }
}

/** Instância única compartilhada pelo processo. */
export const bus = new ViewerEventBus()
