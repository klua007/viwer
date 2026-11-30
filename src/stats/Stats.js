/**
 * @file src/stats/Stats.js
 * @module stats
 *
 * STATS ENGINE V2
 *
 * Contadores de sessão, diários, semanais, mensais e acumulados
 * (persistidos no Database Engine V2).
 */

import { bus } from '../core/EventBus.js'
import { EVENTS } from '../constants.js'

const MEDIA_TYPES = ['image', 'video', 'gif', 'audio', 'document', 'sticker', 'other']

function emptyCounters() {
  return {
    messagesProcessed: 0,
    mediaRecovered: 0,
    byType: Object.fromEntries(MEDIA_TYPES.map((t) => [t, 0])),
    errors: 0,
    skipped: 0,
    duplicatesBlocked: 0,
    totalRecoveryMs: 0,
  }
}

function emptyPeriodBucket() {
  return { messagesProcessed: 0, mediaRecovered: 0, errors: 0, skipped: 0 }
}

function getPeriodKeys(date = new Date()) {
  const iso = date.toISOString()
  const day = iso.slice(0, 10)
  const month = iso.slice(0, 7)

  // Semana ISO (YYYY-Www)
  const tmp = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  const dayNum = tmp.getUTCDay() || 7
  tmp.setUTCDate(tmp.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(tmp.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil(((tmp - yearStart) / 86400000 + 1) / 7)
  const week = `${tmp.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`

  return { day, week, month }
}

export class Stats {
  constructor({ db, persist = true }) {
    this.db = db
    this.persist = persist
    this.startedAt = new Date()
    this.session = emptyCounters()
    this.total = persist ? { ...emptyCounters(), ...db.get('stats', 'total', {}) } : emptyCounters()
    this.total.byType = { ...emptyCounters().byType, ...this.total.byType }
    this.periods = persist
      ? {
          daily: { ...(db.get('stats', 'daily', {}) ?? {}) },
          weekly: { ...(db.get('stats', 'weekly', {}) ?? {}) },
          monthly: { ...(db.get('stats', 'monthly', {}) ?? {}) },
        }
      : { daily: {}, weekly: {}, monthly: {} }
  }

  #bumpPeriods(field) {
    const { day, week, month } = getPeriodKeys()
    for (const [scope, key] of [
      ['daily', day],
      ['weekly', week],
      ['monthly', month],
    ]) {
      if (!this.periods[scope][key]) this.periods[scope][key] = emptyPeriodBucket()
      this.periods[scope][key][field] += 1
    }
    // Mantém até 90 dias de histórico diário para evitar crescimento infinito
    const dayKeys = Object.keys(this.periods.daily).sort()
    while (dayKeys.length > 90) {
      delete this.periods.daily[dayKeys.shift()]
    }
  }

  messageProcessed() {
    this.session.messagesProcessed += 1
    this.total.messagesProcessed += 1
    this.#bumpPeriods('messagesProcessed')
    this.#emit()
  }

  mediaRecovered(mediaType, durationMs) {
    const type = MEDIA_TYPES.includes(mediaType) ? mediaType : 'other'
    this.session.mediaRecovered += 1
    this.session.byType[type] += 1
    this.session.totalRecoveryMs += durationMs
    this.total.mediaRecovered += 1
    this.total.byType[type] += 1
    this.total.totalRecoveryMs += durationMs
    this.#bumpPeriods('mediaRecovered')
    this.#persist()
    this.#emit()
  }

  error() {
    this.session.errors += 1
    this.total.errors += 1
    this.#bumpPeriods('errors')
    this.#persist()
    this.#emit()
  }

  skipped() {
    this.session.skipped += 1
    this.total.skipped += 1
    this.#bumpPeriods('skipped')
    this.#emit()
  }

  duplicateBlocked() {
    this.session.duplicatesBlocked += 1
    this.total.duplicatesBlocked += 1
    this.#emit()
  }

  snapshot() {
    const avgMs =
      this.session.mediaRecovered > 0
        ? Math.round(this.session.totalRecoveryMs / this.session.mediaRecovered)
        : 0
    const { day, week, month } = getPeriodKeys()
    return {
      startedAt: this.startedAt,
      session: { ...this.session },
      total: { ...this.total },
      periods: {
        today: { ...(this.periods.daily[day] ?? emptyPeriodBucket()) },
        thisWeek: { ...(this.periods.weekly[week] ?? emptyPeriodBucket()) },
        thisMonth: { ...(this.periods.monthly[month] ?? emptyPeriodBucket()) },
      },
      avgRecoveryMs: avgMs,
    }
  }

  #persist() {
    if (!this.persist) return
    this.db.set('stats', 'total', this.total)
    this.db.set('stats', 'daily', this.periods.daily)
    this.db.set('stats', 'weekly', this.periods.weekly)
    this.db.set('stats', 'monthly', this.periods.monthly)
  }

  #emit() {
    bus.emit(EVENTS.STATS_UPDATED, this.snapshot())
  }
}
