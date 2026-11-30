/**
 * @file test/menu-plugins.test.js
 * Testes do MenuManager V2 (comandos, autorização, confirmação destrutiva)
 * e Plugin Engine V2 (manifesto, permissões, dependências, isolamento e 5 plugins).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { MenuManager, maskJid } from '../src/menu/index.js'
import { PluginLoader } from '../src/plugins/PluginLoader.js'
import { Database } from '../src/database/Database.js'
import { Stats } from '../src/stats/Stats.js'

function makeConfig(overrides = {}) {
  const store = {
    'viewer.language': 'pt',
    'viewer.theme': 'void-purple',
    'viewer.profile': 'balanced',
    'update.channel': 'stable',
    'plugins.enabled': true,
    'plugins.dir': './plugins',
    'features.recoverOnReply': true,
    'features.recoverOnReaction': true,
    'features.recoverChannelsAuto': true,
    'menu.adminJids': [],
    ...overrides,
  }
  return {
    get: (k) => store[k],
    set: (k, v) => {
      store[k] = v
    },
    save: async () => {},
    resolvePath: (p) => path.resolve(process.cwd(), p),
  }
}

test('MenuManager executa todos os 15 comandos nativos e mascara JIDs', async () => {
  const db = new Database({ file: path.join(os.tmpdir(), `menu-db-${Date.now()}.json`), saveIntervalMs: 100000 })
  const stats = new Stats({ db, persist: false })
  const config = makeConfig()
  const menu = new MenuManager({
    config,
    stats,
    connection: {
      getStatus: () => ({ state: 'open', machineState: 'CONNECTED', totalReconnects: 1, lastLatencyMs: 24 }),
      getSelfJid: () => '5511999998888@s.whatsapp.net',
    },
    cache: { size: 3 },
  })

  const cmds = [
    '/menu',
    '/status',
    '/ping',
    '/version',
    '/help',
    '/stats',
    '/config',
    '/health',
    '/session',
    '/plugins',
    '/logs',
    '/theme',
    '/theme matrix-green',
    '/language en',
    '/language pt',
    '/backup',
    '/about',
  ]

  for (const cmd of cmds) {
    const out = await menu.executeCommand(cmd, { channel: 'terminal' })
    assert.equal(typeof out, 'string', `${cmd} deve retornar texto`)
    assert.ok(out.length > 0, `${cmd} não deve ser vazio`)
  }

  const sessOut = await menu.executeCommand('/session', { channel: 'terminal' })
  assert.equal(sessOut.includes('5511999998888'), false, 'número completo não deve vazar')
  assert.ok(sessOut.includes(maskJid('5511999998888@s.whatsapp.net')))
})

test('MenuManager bloqueia terceiros no WhatsApp e exige confirmação em ações destrutivas', async () => {
  const menu = new MenuManager({
    config: makeConfig(),
    stats: { snapshot: () => ({ startedAt: new Date(), session: {}, total: {}, avgRecoveryMs: 0 }) },
  })

  const blocked = await menu.executeCommand('/status', {
    channel: 'whatsapp',
    fromMe: false,
    remoteJid: 'stranger@s.whatsapp.net',
  })
  assert.equal(blocked, null, 'terceiro não pode executar comandos privilegiados')

  const allowed = await menu.executeCommand('/ping', {
    channel: 'whatsapp',
    fromMe: true,
    remoteJid: 'self@s.whatsapp.net',
  })
  assert.ok(allowed.includes('Pong!'))

  const step1 = await menu.executeCommand('/session reset', { channel: 'terminal' })
  assert.ok(step1.includes('/session reset '))
  const token = step1.match(/\/session reset ([a-f0-9]+)/)?.[1]
  assert.ok(token)

  const step2 = await menu.executeCommand(`/session reset ${token}`, { channel: 'terminal' })
  assert.ok(step2.includes('Session Doctor PRO'))
})

test('PluginLoader V2 carrega os 5 plugins oficiais e isola plugins defeituosos', async () => {
  const config = makeConfig()
  const db = new Database({ file: path.join(os.tmpdir(), `plug-db-${Date.now()}.json`), saveIntervalMs: 100000 })
  const stats = new Stats({ db, persist: false })
  const menu = new MenuManager({ config, stats })

  const loader = new PluginLoader({ config, stats, menu })
  const count = await loader.loadAll()
  assert.equal(count, 5)
  assert.equal(loader.failed.length, 0)

  // Plugin 04 registrou /health-plugin
  const pluginCmdOut = await menu.executeCommand('/health-plugin', { channel: 'terminal' })
  assert.ok(pluginCmdOut.includes('Runtime OK'))

  // Plugin 05 registrou temas customizados
  const themeOut = await menu.executeCommand('/theme cyber-amber', { channel: 'terminal' })
  assert.ok(themeOut.includes('cyber-amber'))

  const diag = await loader.getDiagnostics()
  assert.equal(diag.active.length, 5)

  await loader.stopAll()
})

test('PluginLoader V2 isola plugin com permissão inválida ou erro no register sem travar os válidos', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-plug-iso-'))
  fs.writeFileSync(
    path.join(tmpDir, '01-bad-perm.js'),
    `export default { name: 'bad-perm', permissions: ['system:root'], register() {} }`
  )
  fs.writeFileSync(
    path.join(tmpDir, '02-crash.js'),
    `export default { name: 'crash', permissions: ['events:read'], register() { throw new Error('boom') } }`
  )
  fs.writeFileSync(
    path.join(tmpDir, '03-good.js'),
    `export default { name: 'good', permissions: ['events:read'], register() {} }`
  )

  const config = makeConfig({ 'plugins.dir': tmpDir })
  config.resolvePath = (p) => p
  const loader = new PluginLoader({ config })
  const count = await loader.loadAll()

  assert.equal(count, 1)
  assert.equal(loader.loaded[0].name, 'good')
  assert.equal(loader.failed.length, 2)
  await loader.stopAll()
})
