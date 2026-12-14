/**
 * @file src/supervisor/Diagnostics.js
 * @module supervisor/Diagnostics
 *
 * Classificação de falhas e persistência de relatórios sanitizados de recuperação.
 */

import fs from 'node:fs'
import path from 'node:path'
import { EXIT_CODES } from '../constants.js'
import { sanitizeLogText } from '../logger/index.js'

export const FailureCategory = Object.freeze({
  CRASH: 'CRASH',
  OUT_OF_MEMORY: 'OUT_OF_MEMORY',
  EVENT_LOOP_BLOCKED: 'EVENT_LOOP_BLOCKED',
  FATAL_ERROR: 'FATAL_ERROR',
  DEPENDENCY_ERROR: 'DEPENDENCY_ERROR',
  CONFIG_ERROR: 'CONFIG_ERROR',
  DUPLICATE_INSTANCE: 'DUPLICATE_INSTANCE',
  SESSION_INVALID: 'SESSION_INVALID',
  MANUAL_STOP: 'MANUAL_STOP',
  SYSTEM_SIGNAL: 'SYSTEM_SIGNAL',
  UNKNOWN: 'UNKNOWN',
})

const PERMANENT_CATEGORIES = new Set([
  FailureCategory.SESSION_INVALID,
  FailureCategory.DEPENDENCY_ERROR,
  FailureCategory.CONFIG_ERROR,
  FailureCategory.MANUAL_STOP,
  FailureCategory.DUPLICATE_INSTANCE,
])

export function isPermanentFailure(category) {
  return PERMANENT_CATEGORIES.has(category)
}

/**
 * Classifica a causa provável de encerramento/reinício com base em exitCode,
 * signal, último health-check e últimas linhas de erro.
 */
export function classifyFailure({
  exitCode = null,
  signal = null,
  healthCategory = null,
  stderrTail = '',
  manualStopRequested = false,
} = {}) {
  const tail = String(stderrTail || '').toLowerCase()

  if (manualStopRequested) {
    return {
      category: FailureCategory.MANUAL_STOP,
      summary: 'encerramento manual solicitado',
      permanent: true,
    }
  }

  if (exitCode === EXIT_CODES.SESSION_INVALID) {
    return {
      category: FailureCategory.SESSION_INVALID,
      summary: 'sessão do WhatsApp invalidada — novo pareamento autorizado é necessário',
      permanent: true,
    }
  }
  if (exitCode === EXIT_CODES.DUPLICATE_INSTANCE) {
    return {
      category: FailureCategory.DUPLICATE_INSTANCE,
      summary: 'outra instância ativa — encerre-a antes de iniciar o Supervisor',
      permanent: true,
    }
  }
  if (exitCode === EXIT_CODES.CONFIG_ERROR) {
    return {
      category: FailureCategory.CONFIG_ERROR,
      summary: 'falha permanente de configuração',
      permanent: true,
    }
  }
  if (exitCode === EXIT_CODES.DEPENDENCY_ERROR || tail.includes('cannot find module') || tail.includes('cannot find package')) {
    return {
      category: FailureCategory.DEPENDENCY_ERROR,
      summary: 'dependência ausente ou corrompida (execute npm ci)',
      permanent: true,
    }
  }

  if (
    healthCategory === 'OUT_OF_MEMORY' ||
    exitCode === 134 ||
    exitCode === 137 ||
    tail.includes('out of memory') ||
    tail.includes('heap limit')
  ) {
    return {
      category: FailureCategory.OUT_OF_MEMORY,
      summary: 'falta de memória ou estouro de heap/RAM',
      permanent: false,
    }
  }

  if (healthCategory === 'EVENT_LOOP_BLOCKED') {
    return {
      category: FailureCategory.EVENT_LOOP_BLOCKED,
      summary: 'event loop bloqueado ou processo não respondeu ao heartbeat',
      permanent: false,
    }
  }

  if (signal === 'SIGTERM' || signal === 'SIGINT' || signal === 'SIGKILL' || signal === 'SIGHUP') {
    return {
      category: FailureCategory.SYSTEM_SIGNAL,
      summary: `processo encerrado pelo sinal ${signal}`,
      permanent: false,
    }
  }

  if (healthCategory === 'FATAL_ERROR' || tail.includes('enospc') || tail.includes('eacces')) {
    return {
      category: FailureCategory.FATAL_ERROR,
      summary: 'erro fatal de módulo crítico ou sistema',
      permanent: false,
    }
  }

  if (exitCode !== null && exitCode !== 0) {
    return {
      category: FailureCategory.CRASH,
      summary: `crash inesperado (exit code ${exitCode})`,
      permanent: false,
    }
  }

  if (exitCode === 0) {
    return {
      category: FailureCategory.MANUAL_STOP,
      summary: 'processo encerrado normalmente (exit code 0)',
      permanent: true,
    }
  }

  return {
    category: FailureCategory.UNKNOWN,
    summary: 'causa não determinada',
    permanent: false,
  }
}

/** Grava entrada sanitizada em `recovery-history.json` (máx. 50 registros). */
export function recordRecoveryReport(historyFile, entry) {
  try {
    fs.mkdirSync(path.dirname(historyFile), { recursive: true })
    let list = []
    if (fs.existsSync(historyFile)) {
      const parsed = JSON.parse(fs.readFileSync(historyFile, 'utf8'))
      if (Array.isArray(parsed)) list = parsed
    }
    const clean = {
      at: new Date().toISOString(),
      category: entry.category ?? FailureCategory.UNKNOWN,
      summary: sanitizeLogText(entry.summary ?? ''),
      action: entry.action ?? 'restart',
      attempt: entry.attempt ?? 0,
      delayMs: entry.delayMs ?? 0,
      exitCode: entry.exitCode ?? null,
      signal: entry.signal ?? null,
      detail: entry.detail ? sanitizeLogText(String(entry.detail).slice(0, 240)) : null,
    }
    list.push(clean)
    if (list.length > 50) list = list.slice(-50)
    const tmp = `${historyFile}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, historyFile)
    return clean
  } catch {
    return null
  }
}

export function readRecoveryHistory(historyFile, limit = 10) {
  try {
    if (!fs.existsSync(historyFile)) return []
    const parsed = JSON.parse(fs.readFileSync(historyFile, 'utf8'))
    return Array.isArray(parsed) ? parsed.slice(-limit) : []
  } catch {
    return []
  }
}

export function writeSupervisorStatus(statusFile, payload) {
  try {
    fs.mkdirSync(path.dirname(statusFile), { recursive: true })
    const tmp = `${statusFile}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 })
    fs.renameSync(tmp, statusFile)
  } catch {
    /* melhor esforço */
  }
}

export function readSupervisorStatus(statusFile) {
  try {
    if (!fs.existsSync(statusFile)) return null
    return JSON.parse(fs.readFileSync(statusFile, 'utf8'))
  } catch {
    return null
  }
}
