/**
 * @file test/updater-doctor.test.js
 * Testes do Update Engine V3 e Doctor V3.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { verifyOriginIntegrity, recordUpdateHistory } from '../src/updater/UpdateService.js'
import { runMigrations } from '../src/updater/migrations.js'
import { isProtectedPath } from '../src/updater/backup.js'
import { DoctorService, Severity } from '../src/doctor/DoctorService.js'

test('Update Engine V3 valida integridade de origin, paths protegidos e histórico', () => {
  assert.equal(
    verifyOriginIntegrity('https://github.com/klua007/viwer.git', 'klua007', 'viwer').ok,
    true
  )
  assert.equal(
    verifyOriginIntegrity('https://github.com/evil/fork.git', 'klua007', 'viwer').ok,
    false
  )

  assert.equal(isProtectedPath('session/creds.json'), true)
  assert.equal(isProtectedPath('viewer.config.json'), true)
  assert.equal(isProtectedPath('src/bootstrap.js'), false)

  const histFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'upd-hist-')), 'history.json')
  recordUpdateHistory({ status: 'success', fromVersion: '1.0.0', toVersion: '2.0.0' }, histFile)
  const list = JSON.parse(fs.readFileSync(histFile, 'utf8'))
  assert.equal(list.length, 1)
  assert.equal(list[0].toVersion, '2.0.0')

  const count = runMigrations({ fromVersion: '1.0.0', toVersion: '2.0.0' })
  assert.equal(count, 1)
})

test('Doctor V3 classifica severidades, separa diagnose-only de fix e exporta JSON sanitizado', async () => {
  const doc = new DoctorService({ fix: false, json: false, offline: true })
  // Executa checks offline sem imprimir no stdout capturando saída
  const originalWrite = process.stdout.write
  process.stdout.write = () => true
  let exitCode
  try {
    exitCode = await doc.run()
  } finally {
    process.stdout.write = originalWrite
  }

  assert.equal(exitCode, 0)
  const jsonText = doc.exportReport('json')
  const report = JSON.parse(jsonText)
  assert.equal(report.mode, 'diagnose-only')
  assert.ok(report.summary.ok > 0)
  assert.ok(
    report.checks.every((c) => Object.values(Severity).includes(c.severity))
  )
  assert.equal(jsonText.includes('pairingCode'), false)
})
