/**
 * @file src/logger/RotatingWriter.js
 * @module logger/RotatingWriter
 *
 * Escritor de arquivo com rotação automática por tamanho e retenção por idade.
 */

import fs from 'node:fs'
import path from 'node:path'
import { ensureDirSync } from '../utils/fs.js'

export class RotatingWriter {
  constructor({ dir, baseName = 'viewer', maxBytes = 5 * 1024 * 1024, maxFiles = 5, retentionDays = 14 }) {
    this.dir = dir
    this.baseName = baseName
    this.maxBytes = maxBytes
    this.maxFiles = Math.max(1, maxFiles)
    this.retentionDays = Math.max(1, retentionDays)
    this.file = path.join(dir, `${baseName}.log`)
    this.bytes = 0
    this.ready = false
  }

  open() {
    try {
      ensureDirSync(this.dir)
      this.bytes = fs.existsSync(this.file) ? fs.statSync(this.file).size : 0
      this.ready = true
      this.pruneOldLogs(this.retentionDays)
    } catch {
      this.ready = false
    }
  }

  write(line) {
    if (!this.ready) return
    try {
      const data = Buffer.from(line, 'utf8')
      if (this.bytes + data.length > this.maxBytes) this.#rotate()
      fs.appendFileSync(this.file, data, { mode: 0o600 })
      this.bytes += data.length
    } catch {
      /* falha de disco jamais derruba o Viewer */
    }
  }

  pruneOldLogs(days = this.retentionDays) {
    try {
      const cutoff = Date.now() - Math.max(1, days) * 86400 * 1000
      for (const entry of fs.readdirSync(this.dir)) {
        if (!entry.startsWith(this.baseName) || !entry.endsWith('.log')) continue
        if (entry === `${this.baseName}.log`) continue
        const full = path.join(this.dir, entry)
        const stat = fs.statSync(full)
        if (stat.mtimeMs < cutoff) {
          fs.rmSync(full, { force: true })
        }
      }
    } catch {
      /* melhor esforço */
    }
  }

  #rotate() {
    try {
      const name = (i) => path.join(this.dir, `${this.baseName}.${i}.log`)
      fs.rmSync(name(this.maxFiles - 1), { force: true })
      for (let i = this.maxFiles - 2; i >= 1; i -= 1) {
        if (fs.existsSync(name(i))) fs.renameSync(name(i), name(i + 1))
      }
      if (fs.existsSync(this.file)) fs.renameSync(this.file, name(1))
      this.bytes = 0
    } catch {
      /* mantém o arquivo atual */
    }
  }

  close() {
    this.ready = false
  }
}
