/**
 * @file src/core/TaskQueue.js
 * @module core/TaskQueue
 *
 * Fila de processamento assíncrono com limites de concorrência, tamanho máximo,
 * timeout configurável e cancelamento cooperativo via AbortController.
 */

import { bus } from './EventBus.js'
import { EVENTS } from '../constants.js'
import { ViewerError, ErrorCategory } from '../utils/errors.js'

export class TaskQueue {
  /**
   * @param {object} [options] Opções.
   * @param {string} [options.name='default'] Nome da fila.
   * @param {number} [options.concurrency=3] Tarefas simultâneas máximas.
   * @param {number} [options.maxSize=50] Máximo de itens na fila de espera.
   * @param {number} [options.defaultTimeoutMs=180000] Timeout padrão (ms).
   */
  constructor({ name = 'default', concurrency = 3, maxSize = 50, defaultTimeoutMs = 180000 } = {}) {
    this.name = name
    this.concurrency = Math.max(1, concurrency)
    this.maxSize = Math.max(1, maxSize)
    this.defaultTimeoutMs = Math.max(100, defaultTimeoutMs)

    /** @type {Array<{id: string, fn: Function, controller: AbortController, timeoutMs: number, resolve: Function, reject: Function}>} */
    this.pending = []
    /** @type {Map<string, AbortController>} */
    this.active = new Map()
    this.closed = false
    this.stats = {
      enqueued: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      rejected: 0,
    }
    this.#seq = 0
  }

  #seq

  /**
   * Enfileira uma tarefa assíncrona.
   * @template T
   * @param {(signal: AbortSignal) => Promise<T>} fn Função executada com AbortSignal.
   * @param {{ id?: string, timeoutMs?: number }} [options] Opções da tarefa.
   * @returns {Promise<T>}
   */
  enqueue(fn, options = {}) {
    if (this.closed) {
      this.stats.rejected += 1
      return Promise.reject(new ViewerError(ErrorCategory.UNKNOWN, 'fila encerrada'))
    }
    if (this.pending.length >= this.maxSize) {
      this.stats.rejected += 1
      this.#emitMetrics()
      return Promise.reject(
        new ViewerError(ErrorCategory.UNKNOWN, `fila "${this.name}" cheia (limite=${this.maxSize})`)
      )
    }

    const id = options.id ?? `task-${++this.#seq}`
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs
    const controller = new AbortController()
    this.stats.enqueued += 1

    return new Promise((resolve, reject) => {
      this.pending.push({ id, fn, controller, timeoutMs, resolve, reject })
      this.#emitMetrics()
      this.#drain()
    })
  }

  /**
   * Cancela uma tarefa pendente ou em execução pelo id.
   * @param {string} id Identificador da tarefa.
   * @returns {boolean}
   */
  cancel(id) {
    const idx = this.pending.findIndex((item) => item.id === id)
    if (idx >= 0) {
      const [item] = this.pending.splice(idx, 1)
      item.controller.abort(new Error('tarefa cancelada'))
      this.stats.cancelled += 1
      item.reject(new ViewerError(ErrorCategory.TIMEOUT, 'tarefa cancelada'))
      this.#emitMetrics()
      return true
    }
    const activeCtrl = this.active.get(id)
    if (activeCtrl) {
      activeCtrl.abort(new Error('tarefa cancelada'))
      return true
    }
    return false
  }

  /** Cancela todas as tarefas pendentes e ativas. */
  cancelAll() {
    while (this.pending.length > 0) {
      const item = this.pending.shift()
      item.controller.abort(new Error('fila cancelada'))
      this.stats.cancelled += 1
      item.reject(new ViewerError(ErrorCategory.TIMEOUT, 'fila cancelada'))
    }
    for (const ctrl of this.active.values()) {
      ctrl.abort(new Error('fila cancelada'))
    }
    this.#emitMetrics()
  }

  /** Encerra a fila cancelando pendências. */
  close() {
    this.closed = true
    this.cancelAll()
  }

  /** @returns {object} Métricas da fila. */
  getMetrics() {
    return {
      name: this.name,
      pending: this.pending.length,
      active: this.active.size,
      concurrency: this.concurrency,
      maxSize: this.maxSize,
      ...this.stats,
    }
  }

  #drain() {
    while (this.active.size < this.concurrency && this.pending.length > 0) {
      const item = this.pending.shift()
      void this.#runItem(item)
    }
  }

  async #runItem(item) {
    this.active.set(item.id, item.controller)
    this.#emitMetrics()

    let timeoutHandle = null
    let timedOut = false

    const timeoutPromise = new Promise((_, reject) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true
        item.controller.abort(new Error('tempo limite da tarefa excedido'))
        reject(new ViewerError(ErrorCategory.TIMEOUT, `tarefa "${item.id}" excedeu ${item.timeoutMs}ms`))
      }, item.timeoutMs)
      timeoutHandle.unref?.()
    })

    try {
      const result = await Promise.race([Promise.resolve(item.fn(item.controller.signal)), timeoutPromise])
      if (item.controller.signal.aborted && !timedOut) {
        this.stats.cancelled += 1
        item.reject(new ViewerError(ErrorCategory.TIMEOUT, 'tarefa cancelada'))
      } else {
        this.stats.completed += 1
        item.resolve(result)
      }
    } catch (error) {
      if (item.controller.signal.aborted && !timedOut) {
        this.stats.cancelled += 1
      } else {
        this.stats.failed += 1
      }
      item.reject(error)
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
      this.active.delete(item.id)
      this.#emitMetrics()
      this.#drain()
    }
  }

  #emitMetrics() {
    bus.emit(EVENTS.QUEUE_UPDATED, this.getMetrics())
  }
}
