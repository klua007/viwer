/**
 * @file src/database/Database.js
 * @module database
 *
 * DATABASE ENGINE V2
 *
 * - Persistência JSON atômica (`tmp` + `renameSync`) com controle de concorrência.
 * - Versionamento de schema e migração automática (v1 → v2).
 * - Verificação de integridade (estrutura + checksum SHA-256 dos dados).
 * - Recuperação de corrupção com preservação `.corrupt-<timestamp>` + notificação.
 * - Backup seguro, compactação e política de retenção.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createLogger } from '../logger/index.js'
import { notify, NotificationType } from '../notifications/index.js'

const log = createLogger('BANCO')

export const DB_SCHEMA_VERSION = 2

function computeChecksum(namespacesData) {
  const clean = { ...namespacesData }
  delete clean._meta
  return crypto.createHash('sha256').update(JSON.stringify(clean)).digest('hex').slice(0, 16)
}

export class Database {
  constructor({ file, saveIntervalMs = 30000 }) {
    this.file = file
    this.saveIntervalMs = saveIntervalMs
    /** @type {Record<string, Record<string, unknown>>} */
    this.data = {}
    this.dirty = false
    this.timer = null
    this.writing = false
    this.lastIntegrity = { ok: true, schemaVersion: DB_SCHEMA_VERSION }
  }

  /**
   * Carrega o banco de forma síncrona na abertura e retorna Promise resolvida.
   * Arquivo corrompido é preservado como `.corrupt-*` e o Viewer inicia vazio.
   */
  async load() {
    try {
      if (fs.existsSync(this.file)) {
        const raw = fs.readFileSync(this.file, 'utf8')
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.data = this.#migrate(parsed)
          this.lastIntegrity = this.verifyIntegrity()
          if (!this.lastIntegrity.ok) {
            log.warn(`integridade do banco com alerta: ${this.lastIntegrity.reason}`)
          }
          log.info('banco de dados carregado')
          return
        }
        log.warn('banco com formato inesperado → reiniciado')
      }
    } catch (error) {
      const backup = `${this.file}.corrupt-${Date.now()}`
      try {
        fs.copyFileSync(this.file, backup)
      } catch {
        /* sem permissão */
      }
      log.warn(
        `banco corrompido (${error.message}) → cópia em ${path.basename(backup)}, iniciando vazio`
      )
      notify(NotificationType.DATABASE_CORRUPTED, `Banco corrompido isolado em ${path.basename(backup)}`)
    }
    this.data = { _meta: { schemaVersion: DB_SCHEMA_VERSION, createdAt: new Date().toISOString() } }
    this.lastIntegrity = { ok: true, schemaVersion: DB_SCHEMA_VERSION }
  }

  #migrate(parsed) {
    const out = { ...parsed }
    const version = Number(out._meta?.schemaVersion ?? 1)
    if (version < DB_SCHEMA_VERSION) {
      out._meta = {
        ...(out._meta ?? {}),
        schemaVersion: DB_SCHEMA_VERSION,
        migratedFrom: version,
        migratedAt: new Date().toISOString(),
      }
      this.dirty = true
    }
    return out
  }

  start() {
    this.timer = setInterval(() => {
      if (this.dirty) this.flush()
    }, this.saveIntervalMs)
    this.timer.unref()
  }

  get(namespace, key, fallback = undefined) {
    return this.data[namespace]?.[key] ?? fallback
  }

  getNamespace(namespace) {
    return { ...(this.data[namespace] ?? {}) }
  }

  set(namespace, key, value) {
    if (!this.data[namespace]) this.data[namespace] = {}
    this.data[namespace][key] = value
    this.dirty = true
  }

  delete(namespace, key) {
    if (this.data[namespace] && key in this.data[namespace]) {
      delete this.data[namespace][key]
      this.dirty = true
      return true
    }
    return false
  }

  /** Verifica integridade estrutural e checksum (quando presente). */
  verifyIntegrity() {
    if (!this.data || typeof this.data !== 'object' || Array.isArray(this.data)) {
      return { ok: false, reason: 'estrutura raiz inválida' }
    }
    const storedSum = this.data._meta?.checksum
    if (storedSum) {
      const actualSum = computeChecksum(this.data)
      if (storedSum !== actualSum) {
        return { ok: false, reason: 'checksum divergente (possível edição externa)' }
      }
    }
    return { ok: true, schemaVersion: Number(this.data._meta?.schemaVersion ?? DB_SCHEMA_VERSION) }
  }

  /** Cria backup atômico do arquivo atual (chmod 0o600). */
  async backup(destDir = null) {
    this.flush()
    const targetDir = destDir || path.dirname(this.file)
    fs.mkdirSync(targetDir, { recursive: true })
    const backupFile = path.join(targetDir, `${path.basename(this.file)}.bak-${Date.now()}`)
    const payload = JSON.stringify(this.data, null, 2)
    fs.writeFileSync(backupFile, payload, { mode: 0o600 })
    return backupFile
  }

  /**
   * Compacta coleções removendo buckets vazios e entradas com `expiresAt` vencido.
   * @param {{ retentionDays?: number }} [options]
   * @returns {number} Chaves removidas.
   */
  compact({ retentionDays = 90 } = {}) {
    let removed = 0
    const cutoff = Date.now() - retentionDays * 86400 * 1000
    for (const [ns, bucket] of Object.entries(this.data)) {
      if (ns === '_meta' || !bucket || typeof bucket !== 'object') continue
      for (const [key, val] of Object.entries(bucket)) {
        if (val === undefined || val === null) {
          delete bucket[key]
          removed += 1
          continue
        }
        if (typeof val === 'object' && val.expiresAt && Number(val.expiresAt) < cutoff) {
          delete bucket[key]
          removed += 1
        }
      }
      if (Object.keys(bucket).length === 0) {
        delete this.data[ns]
      }
    }
    if (removed > 0) {
      this.dirty = true
      this.flush()
    }
    return removed
  }

  /** Persiste atomicamente com controle contra escritas concorrentes. */
  flush() {
    if (!this.dirty || this.writing) return
    this.writing = true
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const checksum = computeChecksum(this.data)
      this.data._meta = {
        ...(this.data._meta ?? {}),
        schemaVersion: DB_SCHEMA_VERSION,
        updatedAt: new Date().toISOString(),
        checksum,
      }
      const tmp = `${this.file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 })
      fs.renameSync(tmp, this.file)
      this.dirty = false
      this.lastIntegrity = { ok: true, schemaVersion: DB_SCHEMA_VERSION }
    } catch (error) {
      log.error(`falha ao persistir banco: ${error.message}`)
    } finally {
      this.writing = false
    }
  }

  getHealth() {
    let sizeBytes = 0
    try {
      if (fs.existsSync(this.file)) sizeBytes = fs.statSync(this.file).size
    } catch {
      /* ignora */
    }
    const namespaces = Object.keys(this.data).filter((k) => k !== '_meta')
    return {
      ok: this.lastIntegrity.ok,
      schemaVersion: Number(this.data._meta?.schemaVersion ?? DB_SCHEMA_VERSION),
      namespaces,
      sizeBytes,
      dirty: this.dirty,
    }
  }

  close() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.flush()
  }
}
