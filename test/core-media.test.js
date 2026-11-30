/**
 * @file test/core-media.test.js
 * Testes de Core V2 (EventBus, TaskQueue, CircuitBreaker, ErrorHandler, Lifecycle)
 * e Media Engine V2 (sanitização, validação de mimetype, limpeza de temporários).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { bus } from '../src/core/EventBus.js'
import { TaskQueue } from '../src/core/TaskQueue.js'
import { CircuitBreaker, CircuitState } from '../src/core/CircuitBreaker.js'
import { ErrorHandler, isFatalError } from '../src/core/ErrorHandler.js'
import { LifecycleManager, ModuleStatus } from '../src/core/Lifecycle.js'
import { sanitizeFileName, validateMimetype } from '../src/viewer/sender.js'
import { cleanupTempFiles } from '../src/utils/fs.js'
import { sleep } from '../src/utils/time.js'

test('EventBus contém erros síncronos e assíncronos sem derrubar o processo', async () => {
  let caught = 0
  const errHandler = bus.safeOn('viewer:internal-error', () => {
    caught += 1
  })
  const h1 = bus.safeOn('test:async-err', async () => {
    throw new Error('falha async')
  })
  const h2 = bus.safeOn('test:sync-err', () => {
    throw new Error('falha sync')
  })

  bus.emit('test:async-err')
  bus.emit('test:sync-err')
  await sleep(20)

  assert.equal(caught >= 2, true)
  bus.safeOff('test:async-err', h1)
  bus.safeOff('test:sync-err', h2)
  bus.safeOff('viewer:internal-error', errHandler)
})

test('TaskQueue limita concorrência, tamanho máximo, timeout e cancelamento', async () => {
  const queue = new TaskQueue({ name: 'test', concurrency: 2, maxSize: 2, defaultTimeoutMs: 500 })
  let activePeak = 0
  let current = 0

  const makeTask = (ms) => async () => {
    current += 1
    activePeak = Math.max(activePeak, current)
    await sleep(ms)
    current -= 1
    return 'ok'
  }

  // 2 ativas + 2 pendentes = máximo aceito (4 tarefas simultâneas)
  const t1 = queue.enqueue(makeTask(40), { id: 't1' })
  const t2 = queue.enqueue(makeTask(40), { id: 't2' })
  const t3 = queue.enqueue(makeTask(20), { id: 't3' })
  const t4 = queue.enqueue(makeTask(20), { id: 't4' })

  // 5ª excede maxSize=2 na fila de espera
  await assert.rejects(() => queue.enqueue(makeTask(10), { id: 't5' }), /cheia/)

  assert.equal(queue.cancel('t4'), true)
  await assert.rejects(() => t4, /cancelada/)

  const results = await Promise.all([t1, t2, t3])
  assert.deepEqual(results, ['ok', 'ok', 'ok'])
  assert.equal(activePeak, 2)

  // Timeout
  await assert.rejects(
    () =>
      queue.enqueue(
        async (signal) => {
          await sleep(100)
          return signal.aborted
        },
        { id: 'slow', timeoutMs: 20 }
      ),
    /excedeu/
  )
  queue.close()
})

test('CircuitBreaker abre após falhas e recupera via HALF_OPEN', async () => {
  const cb = new CircuitBreaker({ name: 'net', failureThreshold: 2, resetTimeoutMs: 60 })
  assert.equal(cb.state, CircuitState.CLOSED)

  await assert.rejects(() => cb.execute(() => Promise.reject(new Error('f1'))))
  await assert.rejects(() => cb.execute(() => Promise.reject(new Error('f2'))))
  assert.equal(cb.state, CircuitState.OPEN)

  await assert.rejects(() => cb.execute(() => 'blocked'), /aberto/)

  await sleep(75)
  const ok = await cb.execute(async () => 'recovered')
  assert.equal(ok, 'recovered')
  assert.equal(cb.state, CircuitState.CLOSED)
})

test('ErrorHandler distingue erros recuperáveis de fatais', () => {
  let fatalReason = null
  const handler = new ErrorHandler({
    onFatal: (reason) => {
      fatalReason = reason
    },
  })

  const r1 = handler.handle(new Error('rede instável'), 'downloader')
  assert.equal(r1.fatal, false)
  assert.equal(fatalReason, null)

  const fatalErr = Object.assign(new Error('sem espaço'), { code: 'ENOSPC' })
  assert.equal(isFatalError(fatalErr), true)
  const r2 = handler.handle(fatalErr, 'disk')
  assert.equal(r2.fatal, true)
  assert.ok(fatalReason.includes('disk'))
})

test('LifecycleManager isola módulos opcionais e encerra em ordem reversa', async () => {
  const order = []
  const lc = new LifecycleManager()
  lc.register('db', {
    critical: true,
    init: () => order.push('init:db'),
    start: () => order.push('start:db'),
    stop: () => order.push('stop:db'),
  })
  lc.register('optional-broken', {
    critical: false,
    init: () => {
      throw new Error('falhou opcional')
    },
  })
  lc.register('pipeline', {
    critical: true,
    start: () => order.push('start:pipeline'),
    stop: () => order.push('stop:pipeline'),
  })

  await lc.initAll()
  await lc.startAll()
  const statuses = lc.getStatuses()
  assert.equal(statuses['optional-broken'].status, ModuleStatus.FAILED)
  assert.equal(statuses.db.status, ModuleStatus.RUNNING)

  await lc.stopAll()
  assert.deepEqual(order, ['init:db', 'start:db', 'start:pipeline', 'stop:pipeline', 'stop:db'])
})

test('Media Engine V2 sanitiza fileName, valida mimetype e limpa temporários órfãos', async () => {
  assert.equal(sanitizeFileName('../../etc/passwd\u0000.pdf'), 'passwd.pdf')
  assert.equal(sanitizeFileName('..\\..\\evil\\file:name?.jpg'), 'file_name_.jpg')
  assert.ok(sanitizeFileName('   ').startsWith('viewer-'))

  assert.equal(validateMimetype('image/jpeg'), 'image/jpeg')
  assert.equal(validateMimetype('audio/ogg; codecs=opus'), 'audio/ogg; codecs=opus')
  assert.equal(validateMimetype('text/plain\r\nEvil: 1', 'application/octet-stream'), 'application/octet-stream')

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-clean-'))
  const oldTemp = path.join(tmpDir, 'viewer-old.jpg')
  const foreignFile = path.join(tmpDir, 'user-note.txt')
  fs.writeFileSync(oldTemp, 'abc')
  fs.writeFileSync(foreignFile, 'keep')

  const removed = await cleanupTempFiles(tmpDir, 0)
  assert.equal(removed, 1)
  assert.equal(fs.existsSync(oldTemp), false)
  assert.equal(fs.existsSync(foreignFile), true)
})
