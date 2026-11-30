/**
 * @file src/notifications/index.js
 * @module notifications
 *
 * CENTRAL DE NOTIFICAÇÕES V2
 *
 * - Configurável por tipo de evento.
 * - Rate limiting por tipo de evento (evita tempestade de notificações).
 * - Histórico recente em memória para consultas via menu/diagnóstico.
 */

import { bus } from '../core/EventBus.js'
import { EVENTS } from '../constants.js'
import { createLogger } from '../logger/index.js'

const log = createLogger('NOTIF')

export const NotificationType = Object.freeze({
  NEW_VERSION: 'new-version',
  CRITICAL_ERROR: 'critical-error',
  DATABASE_CORRUPTED: 'database-corrupted',
  LOW_DISK_SPACE: 'low-disk-space',
  SESSION_EXPIRED: 'session-expired',
  UPDATE_COMPLETED: 'update-completed',
  RECOVERY_FAILED: 'recovery-failed',
  RESOURCE_WARNING: 'resource-warning',
})

const prefs = {
  enabled: true,
  rateLimitMs: 10_000,
  events: {},
}

const lastSentAt = new Map()
const history = []
const MAX_HISTORY = 50

/** Atualiza preferências a partir da seção `notifications` da Config. */
export function configureNotifications(notifConfig = {}) {
  if (typeof notifConfig.enabled === 'boolean') prefs.enabled = notifConfig.enabled
  if (Number.isFinite(notifConfig.rateLimitMs)) prefs.rateLimitMs = Math.max(0, notifConfig.rateLimitMs)
  if (notifConfig.events && typeof notifConfig.events === 'object') {
    prefs.events = { ...notifConfig.events }
  }
}

/**
 * Publica uma notificação respeitando preferências e rate limit.
 * @returns {boolean} `true` se emitida, `false` se suprimida.
 */
export function notify(type, message, payload = {}) {
  if (!prefs.enabled) return false
  if (prefs.events[type] === false) return false

  const now = Date.now()
  const bypassRateLimit = type === NotificationType.CRITICAL_ERROR
  const last = lastSentAt.get(type) ?? 0
  if (!bypassRateLimit && prefs.rateLimitMs > 0 && now - last < prefs.rateLimitMs) {
    return false
  }
  lastSentAt.set(type, now)

  const item = { type, message, payload, at: new Date(now).toISOString() }
  history.push(item)
  if (history.length > MAX_HISTORY) history.shift()

  log.info(`notificação [${type}]: ${message}`)
  bus.emit(EVENTS.NOTIFICATION, item)
  return true
}

export function getNotificationHistory(limit = 20) {
  return history.slice(-limit)
}

export function resetNotificationState() {
  lastSentAt.clear()
  history.length = 0
}
