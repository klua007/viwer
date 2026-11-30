import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { spawnSync } from 'node:child_process'

import { downloadToTempFile, resolveExtension } from '../src/viewer/downloader.js'
import {
  buildUniqueTargetPath,
  cleanupOrphanSaveTemps,
  computeFileSha256,
  diagnoseStorage,
  resolveStoragePath,
  saveMediaFile,
} from '../src/viewer/storage.js'
import { RecoveryPipeline } from '../src/viewer/pipeline.js'
import { MessageCache } from '../src/cache/MessageCache.js'
import { Stats } from '../src/stats/Stats.js'
import { Database } from '../src/database/Database.js'
import { MenuManager } from '../src/menu/index.js'
import { Config } from '../src/config/Config.js'
import { defaults } from '../src/config/defaults.js'
import { ErrorCategory, classifyError } from '../src/utils/errors.js'
import { parseMessage } from '../src/viewer/parser.js'

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-media-test-'))
}

function makeTestConfig(dir, overrides = {}) {
  const values = structuredClone(defaults)
  Object.assign(values.media, {
    saveToDisk: true,
    saveDir: path.join(dir, 'saved'),
    tempDir: path.join(dir, 'tmp'),
    organizeByType: true,
    downloadTimeoutMs: 1500,
    sendTimeoutMs: 1500,
    maxRetries: 2,
    retryDelayMs: 50,
    minFreeSpaceMB: 1,
    ...overrides,
  })
  return new Config(values, path.join(dir, 'viewer.config.json'), [])
}

function makeViewOnceMessage(id = 'msg-1', payloadBytes = 128, extra = {}) {
  return {
    key: { remoteJid: '5511999990000@s.whatsapp.net', id, fromMe: false },
    message: {
      viewOnceMessageV2: {
        message: {
          imageMessage: {
            mimetype: 'image/jpeg',
            fileLength: payloadBytes,
            url: 'https://example.invalid/media',
            mediaKey: Buffer.from('12345678901234567890123456789012'),
            ...extra,
          },
        },
      },
    },
  }
}

test('Armazenamento 1-2: escrita segura, criação recursiva e integridade SHA-256 pós-escrita', async () => {
  const dir = makeTmpDir()
  try {
    const payload = crypto.randomBytes(4096)
    const expectedHash = crypto.createHash('sha256').update(payload).digest('hex')
    const src = path.join(dir, 'tmp-download.jpg')
    fs.writeFileSync(src, payload)

    // Diretório de destino ainda não existe (será criado recursivamente)
    const nestedDest = path.join(dir, 'a', 'b', 'c', 'saved')
    const saved = await saveMediaFile({
      sourcePath: src,
      targetDir: nestedDest,
      mediaType: 'image',
      mediaMessage: { mimetype: 'image/jpeg' },
      id: 'id-001',
      organizeByType: true,
      expectedSha256: expectedHash,
      minFreeSpaceMB: 1,
    })

    assert.equal(saved.verified, true)
    assert.equal(saved.sizeBytes, payload.length)
    assert.equal(saved.sha256, expectedHash)
    assert.equal(fs.existsSync(saved.filePath), true)
    assert.equal(await computeFileSha256(saved.filePath), expectedHash)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Armazenamento 3: caminho inválido, arquivo no lugar de diretório e permissão negada', async () => {
  const dir = makeTmpDir()
  try {
    assert.throws(() => resolveStoragePath(''), /inválido/)
    assert.throws(() => resolveStoragePath('/tmp/bad\0path'), /inválido/)

    const fileAsDir = path.join(dir, 'not-a-dir')
    fs.writeFileSync(fileAsDir, 'ocupado')
    const diagFile = await diagnoseStorage(fileAsDir, { testWrite: true })
    assert.equal(diagFile.ok, false)
    assert.equal(diagFile.state, 'ERROR')

    // Permissão negada (se não for root; também valida classifyError EACCES/EROFS)
    assert.equal(classifyError(Object.assign(new Error('denied'), { code: 'EACCES' })), ErrorCategory.PERMISSION)
    assert.equal(classifyError(Object.assign(new Error('rofs'), { code: 'EROFS' })), ErrorCategory.PERMISSION)

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const roDir = path.join(dir, 'readonly')
      fs.mkdirSync(roDir, { mode: 0o555 })
      const diagRo = await diagnoseStorage(roDir, { testWrite: true })
      assert.equal(diagRo.ok, false)
      assert.equal(diagRo.state, 'PERMISSION_DENIED')
      fs.chmodSync(roDir, 0o755)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Armazenamento 4-5: rejeita arquivo de 0 bytes e download incompleto (stream truncado)', async () => {
  const dir = makeTmpDir()
  try {
    // 0 bytes
    await assert.rejects(
      () =>
        downloadToTempFile({
          message: makeViewOnceMessage('empty'),
          mediaType: 'image',
          mediaMessage: { mimetype: 'image/jpeg' },
          tempDir: dir,
          timeoutMs: 1000,
          maxBytes: 1024 * 1024,
          minFreeSpaceMB: 0,
          downloadFn: async () => Readable.from([]),
        }),
      (err) => err.category === ErrorCategory.CORRUPTED && /0 bytes/i.test(err.message)
    )

    // Incompleto (esperado 5000 bytes, entregou apenas 120 bytes)
    await assert.rejects(
      () =>
        downloadToTempFile({
          message: makeViewOnceMessage('trunc', 5000),
          mediaType: 'image',
          mediaMessage: { mimetype: 'image/jpeg', fileLength: 5000 },
          tempDir: dir,
          timeoutMs: 1000,
          maxBytes: 1024 * 1024,
          minFreeSpaceMB: 0,
          downloadFn: async () => Readable.from([Buffer.alloc(120, 7)]),
        }),
      (err) => err.category === ErrorCategory.CORRUPTED && /incompleto/i.test(err.message)
    )

    // Nenhum temporário órfão deve sobrar
    assert.deepEqual(fs.readdirSync(dir), [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Armazenamento 6-7: falha de stream no meio e timeout limpam temporários sem crashar', async () => {
  const dir = makeTmpDir()
  try {
    // Falha de stream após chunk parcial
    await assert.rejects(
      () =>
        downloadToTempFile({
          message: makeViewOnceMessage('stream-err'),
          mediaType: 'video',
          mediaMessage: { mimetype: 'video/mp4' },
          tempDir: dir,
          timeoutMs: 1000,
          maxBytes: 1024 * 1024,
          minFreeSpaceMB: 0,
          downloadFn: async () => {
            const pt = new PassThrough()
            setTimeout(() => {
              pt.write(Buffer.from('partial-video-bytes'))
              pt.destroy(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
            }, 20)
            return pt
          },
        }),
      (err) => err.category === ErrorCategory.NETWORK
    )

    // Timeout
    await assert.rejects(
      () =>
        downloadToTempFile({
          message: makeViewOnceMessage('timeout'),
          mediaType: 'image',
          mediaMessage: { mimetype: 'image/jpeg' },
          tempDir: dir,
          timeoutMs: 80,
          maxBytes: 1024 * 1024,
          minFreeSpaceMB: 0,
          downloadFn: async () => {
            const pt = new PassThrough()
            pt.write(Buffer.from('chunk'))
            return pt // nunca finaliza
          },
        }),
      (err) => err.category === ErrorCategory.TIMEOUT
    )

    assert.deepEqual(fs.readdirSync(dir), [])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Armazenamento 8: falta de espaço simulada retorna NO_SPACE sem gravação parcial', async () => {
  const dir = makeTmpDir()
  try {
    const src = path.join(dir, 'src.jpg')
    fs.writeFileSync(src, Buffer.from('hello-image'))

    await assert.rejects(
      () =>
        saveMediaFile({
          sourcePath: src,
          targetDir: path.join(dir, 'dest'),
          mediaType: 'image',
          mediaMessage: { mimetype: 'image/jpeg' },
          minFreeSpaceMB: 999_999_999, // exige mais espaço que qualquer disco disponível
        }),
      (err) => err.category === ErrorCategory.NO_SPACE
    )

    assert.equal(classifyError(Object.assign(new Error('no space'), { code: 'ENOSPC' })), ErrorCategory.NO_SPACE)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Armazenamento 9-10: nomes duplicados, espaços, caracteres especiais e extensões corretas', () => {
  const dir = makeTmpDir()
  try {
    assert.equal(resolveExtension('audio', { mimetype: 'audio/ogg; codecs=opus' }), '.ogg')
    assert.equal(resolveExtension('document', { fileName: 'relatório férias 2026!.pdf' }), '.pdf')

    const subDir = path.join(dir, 'document')
    fs.mkdirSync(subDir, { recursive: true })

    const p1 = buildUniqueTargetPath({
      baseDir: dir,
      mediaType: 'document',
      mediaMessage: { fileName: 'relatório férias (1):*?.pdf' },
    })
    fs.writeFileSync(p1, '1')

    const p2 = buildUniqueTargetPath({
      baseDir: dir,
      mediaType: 'document',
      mediaMessage: { fileName: 'relatório férias (1):*?.pdf' },
    })
    fs.writeFileSync(p2, '2')

    const p3 = buildUniqueTargetPath({
      baseDir: dir,
      mediaType: 'document',
      mediaMessage: { fileName: 'relatório férias (1):*?.pdf' },
    })

    assert.notEqual(p1, p2)
    assert.notEqual(p2, p3)
    assert.ok(p2.endsWith('-2.pdf'))
    assert.ok(p3.endsWith('-3.pdf'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Armazenamento 11: limpeza de arquivos .tmp parciais após interrupção preservando mídias válidas', async () => {
  const dir = makeTmpDir()
  try {
    const sub = path.join(dir, 'image')
    fs.mkdirSync(sub, { recursive: true })
    const partial = path.join(sub, '.photo.jpg.1234.abc123.tmp')
    const valid = path.join(sub, 'photo.jpg')
    fs.writeFileSync(partial, 'half-written')
    fs.writeFileSync(valid, 'complete-jpeg')

    const cleaned = await cleanupOrphanSaveTemps(dir)
    assert.equal(cleaned, 1)
    assert.equal(fs.existsSync(partial), false)
    assert.equal(fs.existsSync(valid), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Armazenamento 12-13: RecoveryPipeline faz retry controlado, salva no disco com SHA-256, atualiza métricas e /storage funciona', async () => {
  const dir = makeTmpDir()
  const db = new Database({ file: path.join(dir, 'db.json'), saveIntervalMs: 100000 })
  await db.load()
  const cache = new MessageCache({ maxEntries: 50, ttlMs: 60000, sweepIntervalMs: 60000 })
  const stats = new Stats({ db, persist: false })
  const config = makeTestConfig(dir)

  const payload = Buffer.from('FAKE-JPEG-DATA-INTEGRITY-OK-' + 'x'.repeat(256))
  const expectedHash = crypto.createHash('sha256').update(payload).digest('hex')
  let attempts = 0
  let sentCount = 0

  const pipeline = new RecoveryPipeline({
    cache,
    stats,
    config,
    getSocket: () => ({ sendMessage: async () => ({ key: { id: 'sent-1' } }) }),
    getSelfJid: () => '5511999990000@s.whatsapp.net',
    downloadFn: async () => {
      attempts += 1
      if (attempts === 1) {
        throw Object.assign(new Error('temporary reset'), { code: 'ECONNRESET' })
      }
      return Readable.from([payload])
    },
    sendFn: async () => {
      sentCount += 1
      return { key: { id: 'sent-1' } }
    },
  })

  try {
    const msg = makeViewOnceMessage('rec-retry-1', payload.length)
    assert.equal(pipeline.indexIncoming(msg), 'image')

    const ok = await pipeline.recover({
      source: 'reply',
      chatJid: msg.key.remoteJid,
      targetKey: msg.key,
    })

    assert.equal(ok, true)
    assert.equal(attempts, 2, 'deve ter recuperado na 2ª tentativa após falha temporária')
    assert.equal(sentCount, 1)

    const metrics = pipeline.getStorageMetrics()
    assert.equal(metrics.completedDownloads, 1)
    assert.equal(metrics.failedDownloads, 0)
    assert.equal(metrics.storageState, 'OK')
    assert.ok(metrics.lastSavedFile)
    assert.equal(fs.existsSync(metrics.lastSavedFile.path), true)
    assert.equal(metrics.lastSavedFile.sizeBytes, payload.length)
    assert.equal(metrics.lastSavedFile.sha256, expectedHash)
    // Temporários limpos
    assert.deepEqual(fs.readdirSync(path.join(dir, 'tmp')), [])

    // Comando /storage no MenuManager
    const menu = new MenuManager({ config, stats, pipeline })
    const out = await menu.executeCommand('/storage', { channel: 'terminal' })
    assert.ok(out.includes('APROVADO'))
    assert.ok(out.includes('OK'))

    // Resposta com sticker citando View Once também é reconhecida pelo parser
    const stickerReply = parseMessage({
      key: { remoteJid: '5511999990000@s.whatsapp.net', id: 'rep-1', fromMe: true },
      message: {
        stickerMessage: {
          contextInfo: {
            stanzaId: 'rec-retry-1',
            quotedMessage: msg.message,
          },
        },
      },
    })
    assert.equal(stickerReply.quoted?.stanzaId, 'rec-retry-1')
  } finally {
    pipeline.close()
    cache.close()
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI ./viewerctl storage executa teste real de criação, gravação, SHA-256 e limpeza', () => {
  const res = spawnSync(process.execPath, ['scripts/viewerctl.js', 'storage'], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, `viewerctl storage falhou: ${res.stderr}\n${res.stdout}`)
  assert.ok(res.stdout.includes('APROVADO'))
})
