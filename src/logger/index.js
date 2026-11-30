/**
 * @file src/logger/index.js
 * @module logger
 *
 * LOGGER V2
 *
 * - Níveis: TRACE < DEBUG < INFO < SUCCESS < WARN < ERROR < FATAL < SILENT.
 * - Campos estruturados opcionais: `opId`, `category`, metadados extras.
 * - Sanitização automática de tokens, chaves, códigos de pareamento e JIDs/telefones.
 * - Consulta, filtragem e exportação sanitizada em JSON/texto.
 */

import { RotatingWriter } from './RotatingWriter.js'
import { bus } from '../core/EventBus.js'
import { EVENTS } from '../constants.js'
import { formatClock } from '../utils/time.js'

export const LogLevel = Object.freeze({
  trace: 5,
  debug: 10,
  info: 20,
  success: 25,
  warn: 30,
  error: 40,
  fatal: 50,
  silent: 99,
})

const state = {
  level: LogLevel.info,
  writer: null,
  consoleSink: true,
  counts: { trace: 0, debug: 0, info: 0, success: 0, warn: 0, error: 0, fatal: 0 },
}

const recentEntries = []
const RECENT_LIMIT = 200

/**
 * Redige tokens, códigos de pareamento e números completos de telefone em textos de log.
 * @param {string} raw Texto original.
 * @returns {string} Texto sanitizado.
 */
export function sanitizeLogText(raw) {
  return String(raw ?? '')
    .replace(/(\b\d{2})\d{5,10}(\d{2}@s\.whatsapp\.net\b)/gi, '$1***$2')
    .replace(/\b(pairingCode|pairing_code|customPairingCode|token|secret|noiseKey|mediaKey|encKey|authToken)\s*[:=]\s*["']?([A-Za-z0-9+/=._-]{4,})["']?/gi, '$1=[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
}

export function configureLogger(logConfig) {
  state.level = LogLevel[logConfig.level] ?? LogLevel.info
  if (logConfig.fileEnabled) {
    state.writer = new RotatingWriter({
      dir: logConfig.dir,
      maxBytes: (logConfig.maxFileSizeMB ?? 5) * 1024 * 1024,
      maxFiles: logConfig.maxFiles ?? 5,
      retentionDays: logConfig.retentionDays ?? 14,
    })
    state.writer.open()
  }
}

export function getLevel() {
  return state.level
}

export function setLevelByName(name) {
  if (LogLevel[name] !== undefined) state.level = LogLevel[name]
}

export function setConsoleSink(enabled) {
  state.consoleSink = enabled
}

export function getLogCounts() {
  return { ...state.counts }
}

function write(module, level, message, meta = null) {
  const rank = LogLevel[level] ?? LogLevel.info
  if (rank < state.level) return
  if (state.counts[level] !== undefined) state.counts[level] += 1

  const ts = formatClock()
  const safeMsg = sanitizeLogText(message)
  const opSuffix = meta?.opId ? ` [op:${meta.opId}]` : ''
  const catSuffix = meta?.category ? ` [${meta.category}]` : ''
  const line = `[${ts}] [${module}] [${level.toUpperCase()}]${catSuffix}${opSuffix} ${safeMsg}`
  const entry = {
    ts,
    at: new Date().toISOString(),
    module,
    level,
    category: meta?.category ?? null,
    opId: meta?.opId ?? null,
    message: safeMsg,
    line,
  }

  recentEntries.push(entry)
  if (recentEntries.length > RECENT_LIMIT) recentEntries.shift()

  state.writer?.write(line + '\n')
  bus.emit(EVENTS.LOG_ENTRY, entry)

  if (state.consoleSink) {
    const stream =
      level === 'warn' || level === 'error' || level === 'fatal' ? process.stderr : process.stdout
    stream.write(line + '\n')
  }
}

export function createLogger(module) {
  const scope = module.toUpperCase()
  return {
    trace: (msg, meta) => write(scope, 'trace', msg, meta),
    debug: (msg, meta) => write(scope, 'debug', msg, meta),
    info: (msg, meta) => write(scope, 'info', msg, meta),
    success: (msg, meta) => write(scope, 'success', msg, meta),
    warn: (msg, meta) => write(scope, 'warn', msg, meta),
    error: (msg, meta) => write(scope, 'error', msg, meta),
    fatal: (msg, meta) => write(scope, 'fatal', msg, meta),
  }
}

export function getRecentEntries(count = 20) {
  return recentEntries.slice(-count)
}

/** Busca e filtra registros recentes por nível, módulo, categoria, opId ou texto. */
export function queryLogs({ level, module, category, opId, q, limit = 50 } = {}) {
  const needle = q ? String(q).toLowerCase() : null
  return recentEntries
    .filter((e) => {
      if (level && e.level !== level.toLowerCase()) return false
      if (module && e.module !== module.toUpperCase()) return false
      if (category && e.category !== category) return false
      if (opId && e.opId !== opId) return false
      if (needle && !e.line.toLowerCase().includes(needle)) return false
      return true
    })
    .slice(-limit)
}

/** Exporta registros sanitizados em texto ou JSON. */
export function exportSanitizedLogs(format = 'text', filter = {}) {
  const entries = queryLogs({ limit: RECENT_LIMIT, ...filter })
  if (format === 'json') return JSON.stringify(entries, null, 2)
  return entries.map((e) => e.line).join('\n')
}

export function closeLogger() {
  state.writer?.close()
}
