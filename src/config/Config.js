/**
 * @file src/config/Config.js
 * @module config
 *
 * CONFIG ENGINE V2
 *
 * - Versionamento de schema e migração automática (v1 → v2).
 * - Validação de tipos, limites numéricos e detecção de chaves desconhecidas/obsoletas.
 * - Perfis operacionais (`low-resource`, `balanced`, `performance`, `debug`).
 * - Backup, exportação sanitizada (sem credenciais/telefone), importação segura
 *   e restauração de padrões protegida por backup prévio.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ROOT_DIR } from '../constants.js'
import {
  defaults,
  CONFIG_FILE_NAME,
  CONFIG_SAMPLE_NAME,
  CONFIG_SCHEMA_VERSION,
  CONFIG_PROFILES,
  LEGACY_REPO_OWNERS,
} from './defaults.js'
import { atomicWrite, restrictPermissions } from '../utils/fs.js'
import { createLogger } from '../logger/index.js'

const log = createLogger('CONFIG')

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj))
}

function deepMerge(base, user, prefix, onIssue) {
  const out = {}
  for (const [key, defaultVal] of Object.entries(base)) {
    const fullPath = prefix ? `${prefix}.${key}` : key
    const userVal = isPlainObject(user) && Object.hasOwn(user, key) ? user[key] : undefined

    if (userVal === undefined) {
      onIssue(fullPath, 'ausente')
      out[key] = deepClone(defaultVal)
      continue
    }

    if (isPlainObject(defaultVal)) {
      out[key] = deepMerge(defaultVal, userVal, fullPath, onIssue)
      continue
    }

    const defaultType = Array.isArray(defaultVal) ? 'array' : typeof defaultVal
    const userType = Array.isArray(userVal) ? 'array' : typeof userVal
    if (defaultType !== userType) {
      onIssue(fullPath, `tipo esperado ${defaultType}, recebido ${userType}`)
      out[key] = defaultVal
    } else {
      out[key] = userVal
    }
  }
  return out
}

/** Detecta chaves desconhecidas ou obsoletas no JSON do usuário. */
export function detectUnknownKeys(base, user, prefix = '', out = []) {
  if (!isPlainObject(user) || !isPlainObject(base)) return out
  for (const [key, val] of Object.entries(user)) {
    const fullPath = prefix ? `${prefix}.${key}` : key
    if (!Object.hasOwn(base, key)) {
      out.push(fullPath)
    } else if (isPlainObject(base[key]) && isPlainObject(val)) {
      detectUnknownKeys(base[key], val, fullPath, out)
    }
  }
  return out
}

/** Migra configurações antigas (schema v1 → v2) de forma não destrutiva. */
export function migrateConfig(rawUser) {
  if (!isPlainObject(rawUser)) return { migrated: {}, changes: [] }
  const clone = deepClone(rawUser)
  const changes = []
  const version = Number(clone.schemaVersion ?? 1)

  if (version < 2) {
    if (clone.viewer?.theme === 'default') {
      clone.viewer.theme = 'void-purple'
      changes.push('viewer.theme "default" → "void-purple"')
    }
    clone.schemaVersion = CONFIG_SCHEMA_VERSION
    changes.push(`schemaVersion ${version} → ${CONFIG_SCHEMA_VERSION}`)
  }

  return { migrated: clone, changes }
}

export function mergeConfig(base, user, onIssue = () => {}) {
  return deepMerge(base, user, '', onIssue)
}

/** Valida e normaliza limites numéricos da seção `supervisor`. */
export function validateSupervisorConfig(values, onWarn = () => {}) {
  const sup = values?.supervisor
  if (!sup || typeof sup !== 'object') return values

  const clampMin = (key, min, fallback) => {
    if (!Number.isFinite(sup[key]) || sup[key] < min) {
      onWarn(`config.supervisor.${key} (${sup[key]}) abaixo do mínimo (${min}) → ${fallback}`)
      sup[key] = fallback
    }
  }

  clampMin('heartbeatIntervalMs', 500, defaults.supervisor.heartbeatIntervalMs)
  clampMin('heartbeatTimeoutMs', 2000, defaults.supervisor.heartbeatTimeoutMs)
  clampMin('maxMemoryMB', 64, defaults.supervisor.maxMemoryMB)
  clampMin('maxEventLoopLagMs', 200, defaults.supervisor.maxEventLoopLagMs)
  clampMin('baseRestartDelayMs', 500, defaults.supervisor.baseRestartDelayMs)
  clampMin('maxRestartDelayMs', 1000, defaults.supervisor.maxRestartDelayMs)
  clampMin('restartBackoffMultiplier', 1, defaults.supervisor.restartBackoffMultiplier)
  clampMin('stableResetAfterMs', 1000, defaults.supervisor.stableResetAfterMs)
  clampMin('maxRestartsPerWindow', 1, defaults.supervisor.maxRestartsPerWindow)
  clampMin('restartWindowMs', 5000, defaults.supervisor.restartWindowMs)

  if (sup.heartbeatTimeoutMs <= sup.heartbeatIntervalMs) {
    sup.heartbeatTimeoutMs = sup.heartbeatIntervalMs * 3
    onWarn(`config.supervisor.heartbeatTimeoutMs ajustado para ${sup.heartbeatTimeoutMs}ms (> heartbeatIntervalMs)`)
  }
  if (sup.maxRestartDelayMs < sup.baseRestartDelayMs) {
    sup.maxRestartDelayMs = sup.baseRestartDelayMs
    onWarn(`config.supervisor.maxRestartDelayMs ajustado para ${sup.maxRestartDelayMs}ms`)
  }
  return values
}

export function normalizeLegacyValues(values, onWarn = () => {}) {
  const owner = values?.update?.repoOwner
  if (typeof owner === 'string' && LEGACY_REPO_OWNERS.has(owner)) {
    values.update.repoOwner = defaults.update.repoOwner
    onWarn(
      `config.update.repoOwner — valor obsoleto "${owner}" → "${defaults.update.repoOwner}" ` +
        `(atualize ${CONFIG_FILE_NAME} para silenciar)`
    )
  }
  if (values?.connection && !['qr', 'pairing'].includes(values.connection.authMode)) {
    values.connection.authMode = defaults.connection.authMode
    onWarn('config.connection.authMode inválido → usando pairing')
  }
  validateSupervisorConfig(values, onWarn)
  return values
}

export class Config {
  constructor(values, file, issues, extra = {}) {
    this.values = values
    this.file = file
    this.issues = issues
    this.unknownKeys = extra.unknownKeys ?? []
    this.migrations = extra.migrations ?? []
  }

  get(keyPath) {
    let node = this.values
    for (const part of String(keyPath).split('.')) {
      if (node == null || !Object.hasOwn(node, part)) return undefined
      node = node[part]
    }
    return node
  }

  /** Define uma chave por caminho pontuado (ex.: `viewer.theme`). */
  set(keyPath, value) {
    const parts = String(keyPath).split('.')
    if (parts.some((part) => !part || ['__proto__', 'constructor', 'prototype'].includes(part))) {
      return false
    }
    const last = parts.pop()
    if (!last) return false
    let node = this.values
    for (const part of parts) {
      if (!Object.hasOwn(node, part) || !isPlainObject(node[part])) node[part] = {}
      node = node[part]
    }
    node[last] = value
    return true
  }

  /** Aplica um perfil operacional (`low-resource`, `balanced`, `performance`, `debug`). */
  applyProfile(profileName) {
    const key = String(profileName || '').toLowerCase().trim()
    const profile = Object.hasOwn(CONFIG_PROFILES, key) ? CONFIG_PROFILES[key] : null
    if (!profile) {
      throw new Error(`perfil inválido "${profileName}". Opções: ${Object.keys(CONFIG_PROFILES).join(', ')}`)
    }
    this.set('viewer.profile', key)
    for (const [k, v] of Object.entries(profile.overrides)) {
      this.set(k, v)
    }
    return profile
  }

  getAll() {
    return this.values
  }

  /** Cria backup local da configuração antes de alterações críticas. */
  async backup() {
    if (!this.file || !fs.existsSync(this.file)) return null
    const backupPath = `${this.file}.${Date.now()}.bak`
    const content = fs.readFileSync(this.file, 'utf8')
    await atomicWrite(backupPath, content)
    await restrictPermissions(backupPath, 0o600)
    return backupPath
  }

  /** Exporta configuração sanitizada (mascara número e código de pareamento). */
  exportSanitized() {
    const copy = deepClone(this.values)
    if (copy.connection?.phoneNumber) copy.connection.phoneNumber = '***MASKED***'
    if (copy.connection?.customPairingCode) copy.connection.customPairingCode = '***MASKED***'
    return copy
  }

  /** Importa JSON externo validando e mesclando contra o schema oficial. */
  async importSafe(raw) {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!isPlainObject(parsed)) throw new Error('configuração importada deve ser um objeto JSON')
    await this.backup()
    const { migrated } = migrateConfig(parsed)
    const merged = normalizeLegacyValues(mergeConfig(defaults, migrated))
    // Preserva phoneNumber local se importação veio mascarada
    if (merged.connection.phoneNumber === '***MASKED***') {
      merged.connection.phoneNumber = this.values.connection?.phoneNumber ?? ''
    }
    if (merged.connection.customPairingCode === '***MASKED***') {
      merged.connection.customPairingCode = this.values.connection?.customPairingCode ?? ''
    }
    this.values = merged
    await this.save()
    return this.values
  }

  /** Restaura valores padrão mantendo backup do arquivo anterior. */
  async resetDefaults() {
    await this.backup()
    this.values = deepClone(defaults)
    await this.save()
  }

  async save() {
    await atomicWrite(this.file, JSON.stringify(this.values, null, 2) + '\n')
    await restrictPermissions(this.file, 0o600)
  }

  resolvePath(relative) {
    if (!relative || typeof relative !== 'string') return ROOT_DIR
    const trimmed = relative.trim()
    if (trimmed === '~' || trimmed.startsWith('~/')) {
      return path.join(os.homedir(), trimmed.slice(2))
    }
    return path.isAbsolute(trimmed) ? trimmed : path.join(ROOT_DIR, trimmed)
  }
}

export async function loadConfig() {
  const file = path.join(ROOT_DIR, CONFIG_FILE_NAME)
  const issues = []
  let user = {}

  const onIssue = (keyPath, reason) => {
    issues.push(`${keyPath}: ${reason}`)
    log.warn(`config.${keyPath} — ${reason} → usando padrão`)
  }

  try {
    if (!fs.existsSync(file)) {
      const sample = path.join(ROOT_DIR, CONFIG_SAMPLE_NAME)
      const seed = fs.existsSync(sample)
        ? fs.readFileSync(sample, 'utf8')
        : JSON.stringify(defaults, null, 2)
      await atomicWrite(file, seed.endsWith('\n') ? seed : seed + '\n')
      await restrictPermissions(file, 0o600)
      log.info(`arquivo de configuração criado em ${CONFIG_FILE_NAME}`)
    }
    user = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isPlainObject(user)) {
      log.warn('arquivo de configuração inválido (não é um objeto) → usando padrões')
      user = {}
    }
  } catch (error) {
    log.warn(`falha ao ler configuração (${error.message}) → usando padrões`)
    user = {}
  }

  const unknownKeys = detectUnknownKeys(defaults, user)
  for (const uk of unknownKeys) {
    log.warn(`chave desconhecida/obsoleta em ${CONFIG_FILE_NAME}: ${uk}`)
  }

  const { migrated, changes } = migrateConfig(user)
  const values = normalizeLegacyValues(deepMerge(defaults, migrated, '', onIssue), (message) =>
    log.warn(message)
  )
  const config = new Config(values, file, issues, { unknownKeys, migrations: changes })
  log.info('configuração carregada')
  return config
}
