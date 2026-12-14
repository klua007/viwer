import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pruneBackups, restoreBackup } from '../src/updater/backup.js'

test('rollback rejeita caminhos não permitidos antes de modificar arquivos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viwer-backup-'))
  try {
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ items: ['../unrelated'] }))
    assert.throws(() => restoreBackup(dir), /Backup inválido/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('limpeza não remove diretórios alheios ou backups incompletos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viwer-backup-'))
  try {
    for (const name of ['2026-01-01', '2026-02-01', 'unrelated']) {
      fs.mkdirSync(path.join(dir, name))
      if (name !== 'unrelated') {
        fs.writeFileSync(path.join(dir, name, 'meta.json'), JSON.stringify({ origin: 'viewer-update', items: ['session'] }))
      }
    }
    pruneBackups(dir, 0)
    assert.equal(fs.readdirSync(dir).length, 3)
    pruneBackups(dir, 1)
    assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-02-01', 'unrelated'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
