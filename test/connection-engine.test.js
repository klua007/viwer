/**
 * @file test/connection-engine.test.js
 * Testes da máquina de estados, backoff com jitter, proteção contra
 * sockets duplicados, limpeza de listeners/timers e detecção de sessão
 * inválida/corrompida no Connection Engine V2.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import {
  Connection,
  ConnectionState,
  computeReconnectDelay,
  inspectSessionIntegrity,
} from '../src/connection/Connection.js'
import { bus } from '../src/core/EventBus.js'
import { EVENTS } from '../src/constants.js'

function makeConfig(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-conn-'))
  const values = {
    'connection.sessionDir': dir,
    'connection.phoneNumber': '',
    'connection.customPairingCode': '',
    'connection.authMode': 'qr',
    'connection.browser': ['Mac OS', 'Chrome', '120.0.0'],
    'connection.markOnlineOnConnect': false,
    'connection.syncFullHistory': false,
    'connection.reconnect.enabled': true,
    'connection.reconnect.maxAttempts': 2,
    'connection.reconnect.baseDelayMs': 20,
    'connection.reconnect.maxDelayMs': 80,
    ...overrides,
  }
  return {
    dir,
    get: (k) => values[k],
    resolvePath: (p) => p,
  }
}

function makeMockBaileys(sockets) {
  const DisconnectReason = {
    loggedOut: 401,
    badSession: 500,
    multideviceMismatch: 411,
    connectionReplaced: 440,
    restartRequired: 515,
  }
  return {
    DisconnectReason,
    jidNormalizedUser: (j) => j,
    bytesToCrockford: () => 'ABCD1234',
    useMultiFileAuthState: async () => ({
      state: { creds: { registered: true, me: { id: '5511999999999@s.whatsapp.net' } } },
      saveCreds: async () => {},
    }),
    default: () => {
      const ev = new EventEmitter()
      const ws = new EventEmitter()
      ws.isOpen = true
      const sock = {
        ev,
        ws,
        user: { id: '5511999999999@s.whatsapp.net' },
        ended: false,
        end() {
          this.ended = true
        },
      }
      sockets.push(sock)
      return sock
    },
  }
}

test('computeReconnectDelay aplica backoff exponencial e jitter dentro dos limites', () => {
  assert.equal(computeReconnectDelay(0, 1000, 10000, 0), 1000)
  assert.equal(computeReconnectDelay(1, 1000, 10000, 0), 2000)
  assert.equal(computeReconnectDelay(4, 1000, 10000, 0), 10000)

  const low = computeReconnectDelay(0, 1000, 10000, 0.2, () => 0)
  const high = computeReconnectDelay(0, 1000, 10000, 0.2, () => 1)
  assert.equal(low, 800)
  assert.equal(high, 1200)
})

test('inspectSessionIntegrity detecta sessão válida, ausente e corrompida', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-sess-'))
  assert.equal(inspectSessionIntegrity(path.join(base, 'nao-existe')).valid, true)

  const orphanDir = path.join(base, 'orphan')
  fs.mkdirSync(orphanDir)
  fs.writeFileSync(path.join(orphanDir, 'app-state-sync-key-1.json'), '{}')
  const orphanRes = inspectSessionIntegrity(orphanDir)
  assert.equal(orphanRes.valid, false)
  assert.ok(orphanRes.corruptedReason.includes('sem creds.json'))

  const badJsonDir = path.join(base, 'bad')
  fs.mkdirSync(badJsonDir)
  fs.writeFileSync(path.join(badJsonDir, 'creds.json'), '{broken')
  const badRes = inspectSessionIntegrity(badJsonDir)
  assert.equal(badRes.valid, false)

  const goodDir = path.join(base, 'good')
  fs.mkdirSync(goodDir)
  fs.writeFileSync(path.join(goodDir, 'creds.json'), JSON.stringify({ registered: true }))
  const goodRes = inspectSessionIntegrity(goodDir)
  assert.equal(goodRes.valid, true)
  assert.equal(goodRes.registered, true)
})

test('preparePairing recusa sessão corrompida sem apagar arquivos', async () => {
  const cfg = makeConfig()
  const credsFile = path.join(cfg.dir, 'creds.json')
  fs.writeFileSync(credsFile, '{corrupted-json')
  const conn = new Connection({ config: cfg, baileysApi: makeMockBaileys([]) })

  await assert.rejects(() => conn.preparePairing(), /sessão corrompida/)
  assert.equal(conn.machineState, ConnectionState.SESSION_INVALID)
  assert.equal(fs.existsSync(credsFile), true, 'não deve apagar sessão silenciosamente')
})

test('máquina de estados transiciona open, close (loggedOut/badSession) e limpa listeners', async () => {
  const sockets = []
  const cfg = makeConfig()
  const conn = new Connection({ config: cfg, baileysApi: makeMockBaileys(sockets) })
  conn.waVersion = '2.3000.1'

  await conn.preparePairing()
  conn.auth = { state: { creds: { registered: true } }, saveCreds: async () => {} }
  await conn.start()

  assert.equal(sockets.length, 1)
  assert.equal(conn.machineState, ConnectionState.CONNECTING)

  let qrSeen = null
  const qrOff = bus.safeOn(EVENTS.CONNECTION_QR, ({ qr }) => {
    qrSeen = qr
  })

  await conn.handleConnectionUpdate({ qr: 'QR-DATA-123' })
  assert.equal(conn.machineState, ConnectionState.PAIRING)
  assert.equal(qrSeen, 'QR-DATA-123')
  bus.safeOff(EVENTS.CONNECTION_QR, qrOff)

  await conn.handleConnectionUpdate({ connection: 'open' })
  assert.equal(conn.machineState, ConnectionState.CONNECTED)
  assert.equal(conn.state, 'open')

  // badSession não apaga creds e exige novo pareamento autorizado
  await conn.handleConnectionUpdate({
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 500 } } },
  })
  assert.equal(conn.machineState, ConnectionState.SESSION_INVALID)
  assert.equal(conn.shouldReconnect, false)

  // loggedOut transiciona para AUTHENTICATION_REQUIRED
  await conn.handleConnectionUpdate({
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 401 } } },
  })
  assert.equal(conn.machineState, ConnectionState.AUTHENTICATION_REQUIRED)

  await conn.close()
  assert.equal(conn.machineState, ConnectionState.STOPPED)
  assert.equal(sockets[0].ended, true)
  assert.equal(sockets[0].ev.listenerCount('connection.update'), 0)
})

test('reconexão respeita maxAttempts e não cria sockets duplicados', async () => {
  const sockets = []
  const cfg = makeConfig({
    'connection.reconnect.maxAttempts': 1,
    'connection.reconnect.baseDelayMs': 15,
    'connection.reconnect.maxDelayMs': 20,
  })
  const conn = new Connection({ config: cfg, baileysApi: makeMockBaileys(sockets) })
  conn.waVersion = '2.3000.1'
  await conn.preparePairing()
  await conn.start()

  // Primeira queda -> reconecta (cria socket 2 e encerra socket 1)
  await conn.handleConnectionUpdate({
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 428 } } },
  })
  assert.equal(sockets.length, 2)
  assert.equal(sockets[0].ended, true)
  assert.equal(sockets[0].ev.listenerCount('connection.update'), 0)

  // Segunda queda -> atinge maxAttempts=1 -> ERROR e para de reconectar
  await conn.handleConnectionUpdate({
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 428 } } },
  })
  assert.equal(conn.machineState, ConnectionState.ERROR)
  assert.equal(conn.shouldReconnect, false)
  assert.equal(sockets.length, 2)

  await conn.close()
})
