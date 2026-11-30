/**
 * @file test/subsystems-v2.test.js
 * Testes dos subsistemas V2 da Fase 7:
 * Config V2, Database V2, Logger V2, Notifications V2 e Stats V2.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  Config,
  migrateConfig,
  detectUnknownKeys,
  mergeConfig,
} from '../src/config/Config.js'
import { defaults, CONFIG_SCHEMA_VERSION } from '../src/config/defaults.js'
import { Database } from '../src/database/Database.js'
import {
  createLogger,
  sanitizeLogText,
  queryLogs,
  exportSanitizedLogs,
  setLevelByName,
} from '../src/logger/index.js'
import {
  notify,
  NotificationType,
  configureNotifications,
  getNotificationHistory,
  resetNotificationState,
} from '../src/notifications/index.js'
import { Stats } from '../src/stats/Stats.js'

test('Config V2 migra schema v1 -> v2, detecta chaves desconhecidas, aplica perfis e mascara exportação', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-cfg-'))
  const file = path.join(dir, 'viewer.config.json')

  const rawV1 = {
    viewer: { language: 'pt-BR', theme: 'default' },
    connection: { phoneNumber: '5511988887777', customPairingCode: 'ABCD1234' },
    legacyUnknown: { foo: 1 },
  }
  const unknown = detectUnknownKeys(defaults, rawV1)
  assert.ok(unknown.includes('legacyUnknown'))

  const { migrated, changes } = migrateConfig(rawV1)
  assert.equal(migrated.schemaVersion, CONFIG_SCHEMA_VERSION)
  assert.equal(migrated.viewer.theme, 'void-purple')
  assert.ok(changes.length >= 2)

  const merged = mergeConfig(defaults, migrated)
  const cfg = new Config(merged, file, [])
  await cfg.save()

  const sanitized = cfg.exportSanitized()
  assert.equal(sanitized.connection.phoneNumber, '***MASKED***')
  assert.equal(sanitized.connection.customPairingCode, '***MASKED***')

  cfg.applyProfile('low-resource')
  assert.equal(cfg.get('viewer.profile'), 'low-resource')
  assert.equal(cfg.get('media.maxConcurrent'), 1)

  await cfg.importSafe({ viewer: { theme: 'matrix-green' }, connection: { phoneNumber: '***MASKED***' } })
  assert.equal(cfg.get('viewer.theme'), 'matrix-green')
  assert.equal(cfg.get('connection.phoneNumber'), '5511988887777')

  await cfg.resetDefaults()
  assert.equal(cfg.get('viewer.theme'), 'void-purple')
  const backups = fs.readdirSync(dir).filter((f) => f.endsWith('.bak'))
  assert.ok(backups.length >= 2)
})

test('Database V2 verifica checksum de integridade, gera backup e compacta vencidos', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-db2-'))
  const file = path.join(dir, 'viewer.db.json')
  const db = new Database({ file, saveIntervalMs: 100000 })
  await db.load()

  db.set('cacheMeta', 'old', { expiresAt: Date.now() - 1000 * 86400 * 120 })
  db.set('cacheMeta', 'fresh', { expiresAt: Date.now() + 86400 * 1000 })
  db.flush()

  assert.equal(db.verifyIntegrity().ok, true)
  const health = db.getHealth()
  assert.equal(health.ok, true)
  assert.equal(health.schemaVersion, 2)

  const bak = await db.backup()
  assert.equal(fs.existsSync(bak), true)

  const removed = db.compact({ retentionDays: 90 })
  assert.equal(removed, 1)
  assert.equal(db.get('cacheMeta', 'old'), undefined)
  assert.ok(db.get('cacheMeta', 'fresh'))

  // Simula alteração externa adulterando o checksum
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  raw.cacheMeta.tampered = true
  fs.writeFileSync(file, JSON.stringify(raw))

  const db2 = new Database({ file, saveIntervalMs: 100000 })
  await db2.load()
  assert.equal(db2.verifyIntegrity().ok, false)
  db.close()
  db2.close()
})

test('Logger V2 sanitiza dados sensíveis e suporta consulta/exportação estruturada', () => {
  const sanitized = sanitizeLogText(
    'pairingCode=ABCD-1234 Bearer tok_secret123 user=5511999998888@s.whatsapp.net'
  )
  assert.equal(sanitized.includes('ABCD-1234'), false)
  assert.equal(sanitized.includes('tok_secret123'), false)
  assert.equal(sanitized.includes('5511999998888'), false)

  setLevelByName('trace')
  const log = createLogger('TESTV2')
  log.success('operação concluída', { opId: 'op-77', category: 'media' })

  const hits = queryLogs({ module: 'TESTV2', opId: 'op-77' })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].category, 'media')

  const exported = exportSanitizedLogs('json', { module: 'TESTV2' })
  const parsed = JSON.parse(exported)
  assert.equal(parsed[0].opId, 'op-77')
  setLevelByName('info')
})

test('Notifications V2 respeita preferências e rate limit', () => {
  resetNotificationState()
  configureNotifications({
    enabled: true,
    rateLimitMs: 60_000,
    events: { 'low-disk-space': false },
  })

  assert.equal(notify(NotificationType.LOW_DISK_SPACE, 'disco baixo'), false)
  assert.equal(notify(NotificationType.NEW_VERSION, 'v2.1.0'), true)
  assert.equal(notify(NotificationType.NEW_VERSION, 'v2.1.0 duplicada'), false)
  assert.equal(notify(NotificationType.CRITICAL_ERROR, 'falha crítica'), true)
  assert.equal(getNotificationHistory().length, 2)

  configureNotifications({ enabled: true, rateLimitMs: 10_000, events: {} })
  resetNotificationState()
})

test('Stats V2 contabiliza métricas diárias, semanais e mensais', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-st2-'))
  const db = new Database({ file: path.join(dir, 'db.json'), saveIntervalMs: 100000 })
  const stats = new Stats({ db, persist: true })

  stats.messageProcessed()
  stats.mediaRecovered('image', 420)
  const snap = stats.snapshot()
  assert.equal(snap.periods.today.mediaRecovered, 1)
  assert.equal(snap.periods.thisWeek.mediaRecovered, 1)
  assert.equal(snap.periods.thisMonth.mediaRecovered, 1)
  db.close()
})
