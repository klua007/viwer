/**
 * @file src/updater/migrations.js
 * @module updater/migrations
 *
 * Migrações automáticas idempotentes executadas durante atualizações.
 */

import fs from 'node:fs'
import path from 'node:path'
import { ROOT_DIR } from '../constants.js'
import { compareSemver } from '../utils/semver.js'
import { ensureDirSync, restrictPermissionsSync } from '../utils/fs.js'

export const migrations = [
  {
    version: '1.0.0',
    name: 'baseline: diretórios do usuário',
    up: () => {
      for (const dir of ['session', 'data', 'logs', 'backups', 'tmp', 'plugins']) {
        ensureDirSync(path.join(ROOT_DIR, dir))
      }
    },
  },
  {
    version: '2.0.0',
    name: 'v2: permissões restritas em session/data/logs e diretórios padrão',
    up: () => {
      for (const dir of ['session', 'data', 'logs', 'backups', 'tmp', 'plugins']) {
        const target = path.join(ROOT_DIR, dir)
        ensureDirSync(target)
        if (dir === 'session' || dir === 'data' || dir === 'logs') {
          restrictPermissionsSync(target, 0o700)
        }
      }
    },
  },
]

export function runMigrations({ fromVersion, toVersion, log = () => {} }) {
  const pending = migrations
    .filter((migration) => {
      const afterFrom = compareSemver(migration.version, fromVersion) > 0
      const upToTarget = compareSemver(migration.version, toVersion) <= 0
      return afterFrom && upToTarget
    })
    .sort((a, b) => compareSemver(a.version, b.version))

  for (const migration of pending) {
    log(`migração ${migration.version}: ${migration.name}`)
    migration.up({ root: ROOT_DIR, fs, path })
  }
  return pending.length
}
