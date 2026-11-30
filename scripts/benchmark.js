#!/usr/bin/env node
/**
 * @file scripts/benchmark.js
 * Benchmark reproduzível dos subsistemas do Viewer V2 (Core, Cache, Dashboard V3, Database V2).
 * Mede latência, uso de RSS/Heap e redução de I/O de terminal da renderização diferencial.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import { MessageCache } from '../src/cache/MessageCache.js'
import { TaskQueue } from '../src/core/TaskQueue.js'
import { Database } from '../src/database/Database.js'
import { Stats } from '../src/stats/Stats.js'
import { Dashboard } from '../src/terminal/Dashboard.js'

const mb = (bytes) => (bytes / (1024 * 1024)).toFixed(2)

async function run() {
  const startMem = process.memoryUsage()

  // 1. MessageCache: 10.000 set + lookup
  const cache = new MessageCache({ maxEntries: 500, ttlMinutes: 60, sweepIntervalSeconds: 600 })
  const tCache0 = performance.now()
  for (let i = 0; i < 10_000; i += 1) {
    cache.set({ key: { remoteJid: `chat${i % 50}@s.whatsapp.net`, id: `id-${i}` } }, 'image')
  }
  for (let i = 9500; i < 10_000; i += 1) {
    cache.lookup(`chat${i % 50}@s.whatsapp.net`, `id-${i}`)
  }
  const cacheMs = performance.now() - tCache0
  cache.close()

  // 2. TaskQueue: 200 tarefas assíncronas com concorrência limitada a 4
  const queue = new TaskQueue({ name: 'bench', concurrency: 4, maxSize: 250, defaultTimeoutMs: 5000 })
  const tQueue0 = performance.now()
  await Promise.all(
    Array.from({ length: 200 }, (_, i) =>
      queue.enqueue(async () => i * 2, { id: `q-${i}` })
    )
  )
  const queueMs = performance.now() - tQueue0
  queue.close()

  // 3. Database V2: 500 writes + atomic flush + SHA-256 verifyIntegrity
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-bench-'))
  const db = new Database({ file: path.join(tmpDir, 'bench.db.json'), saveIntervalMs: 100_000 })
  await db.load()
  const tDb0 = performance.now()
  for (let i = 0; i < 500; i += 1) {
    db.set('bench', `k-${i}`, { v: i })
  }
  db.flush()
  const ok = db.verifyIntegrity().ok
  const dbMs = performance.now() - tDb0
  db.close()

  // 4. Dashboard V3: Full first render vs 100 differential renders
  const stats = new Stats({ db, persist: false })
  const cfg = {
    get: (k) =>
      ({
        'viewer.theme': 'void-purple',
        'dashboard.logLines': 6,
        'dashboard.enabled': true,
        'dashboard.refreshMs': 2000,
        'update.channel': 'stable',
      })[k],
  }
  const dash = new Dashboard({
    config: cfg,
    connection: { getStatus: () => ({ state: 'open', machineState: 'CONNECTED', totalReconnects: 0 }), waVersion: '2.3000.0' },
    stats,
    cache: { size: 12 },
  })

  let writtenBytes = 0
  const origWrite = process.stdout.write
  process.stdout.write = (chunk) => {
    writtenBytes += Buffer.byteLength(String(chunk))
    return true
  }

  let firstFrameBytes = 0
  let diffTotalBytes = 0
  let diffMs = 0
  try {
    dash.running = true
    dash.render()
    firstFrameBytes = writtenBytes
    writtenBytes = 0

    const tDash0 = performance.now()
    for (let i = 0; i < 100; i += 1) {
      dash.tick += 1
      dash.render()
    }
    diffMs = performance.now() - tDash0
    diffTotalBytes = writtenBytes
    dash.running = false
  } finally {
    process.stdout.write = origWrite
  }

  const endMem = process.memoryUsage()

  const summary = {
    node: process.version,
    platform: `${os.platform()}/${os.arch()}`,
    cpus: os.cpus().length,
    rssMB: `${mb(endMem.rss)} (delta +${mb(Math.max(0, endMem.rss - startMem.rss))} MB)`,
    heapUsedMB: mb(endMem.heapUsed),
    cache10kOpsMs: Number(cacheMs.toFixed(2)),
    taskQueue200TasksMs: Number(queueMs.toFixed(2)),
    db500WritesAtomicFlushMs: Number(dbMs.toFixed(2)),
    dbIntegrityOk: ok,
    dashboardFirstFrameBytes: firstFrameBytes,
    dashboard100DiffRendersBytes: diffTotalBytes,
    dashboard100DiffRendersMs: Number(diffMs.toFixed(2)),
    dashboardAvgBytesPerDiffRender: Number((diffTotalBytes / 100).toFixed(1)),
  }

  process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
  fs.rmSync(tmpDir, { recursive: true, force: true })
}

run()
