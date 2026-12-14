import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { config } from '../src/config.mjs'
import { SessionManager, maskIdentifier, sanitizeLogMessage } from '../src/session-manager.mjs'
import { createApp } from '../src/server.mjs'

function makeTempDirs() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-pro-'))
  return {
    base,
    sessionDir: path.join(base, 'session'),
    trashDir: path.join(base, '.trash'),
    historyFile: path.join(base, 'history.json')
  }
}

test('usa 127.0.0.1 por padrão e não apaga sessão automaticamente no 401', () => {
  assert.equal(config.host, '127.0.0.1')
  assert.equal(config.autoWipeOnLogout, false)
})

test('mascaramento e sanitização nunca expõem números completos ou códigos', () => {
  assert.equal(maskIdentifier('5519999991234@s.whatsapp.net'), '*********1234@s.whatsapp.net')
  const sanitized = sanitizeLogMessage('Código ABCD-1234 e segredo AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==')
  assert.ok(!sanitized.includes('ABCD-1234'))
  assert.ok(sanitized.includes('****-****'))
  assert.ok(sanitized.includes('[REDACTED]'))
})

test('diagnóstico identifica sessão corrompida, exporta relatório sanitizado e exige confirmação no wipe', async () => {
  const dirs = makeTempDirs()
  fs.mkdirSync(dirs.sessionDir, { recursive: true })
  fs.writeFileSync(path.join(dirs.sessionDir, 'creds.json'), '{broken-json')

  const mgr = new SessionManager({ ...dirs, logLevel: 'silent' })
  const diag = await mgr.diagnose({ skipNetwork: true })
  assert.equal(diag.health, 'error')
  assert.ok(diag.problems.some((p) => p.title.includes('corrompido')))

  // Sem confirm: true, não apaga
  await assert.rejects(() => mgr.wipe({}), /Confirmação explícita obrigatória/)
  assert.equal(fs.existsSync(path.join(dirs.sessionDir, 'creds.json')), true)

  // Relatório sanitizado
  const txt = await mgr.exportSanitizedReport('text', { skipNetwork: true })
  assert.ok(txt.includes('RELATÓRIO SANITIZADO'))

  // Com confirm: true, move para .trash
  await mgr.wipe({ confirm: true })
  assert.equal(fs.existsSync(path.join(dirs.sessionDir, 'creds.json')), false)
  assert.ok((await mgr.listTrash()).length === 1)
  assert.ok(mgr.getHistory().some((h) => h.action === 'session-reset'))
})

test('servidor protege rotas contra acesso sem token, CSRF e respeita diagnoseOnly', async () => {
  const dirs = makeTempDirs()
  fs.mkdirSync(dirs.sessionDir, { recursive: true })
  fs.writeFileSync(
    path.join(dirs.sessionDir, 'creds.json'),
    JSON.stringify({
      registered: true,
      me: { id: '5519999994321@s.whatsapp.net' },
      noiseKey: { private: 'SECRET_NOISE_KEY' },
      signedIdentityKey: { private: 'SECRET_IDENTITY' },
      pairingCode: 'XYZ12345'
    })
  )

  const token = 'test-secret-token-123456'
  const mgr = new SessionManager({ ...dirs, logLevel: 'silent', diagnoseOnly: false })
  const app = createApp({ manager: mgr, authToken: token, diagnoseOnly: false, host: '127.0.0.1' })

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    // 1. Sem token -> 401
    const unauth = await fetch(`${baseUrl}/api/state`)
    assert.equal(unauth.status, 401)

    // 2. Com token -> 200 e sem vazamento de chaves privadas/pairingCode
    const authRes = await fetch(`${baseUrl}/api/doctor?skipNetwork=1`, {
      headers: { 'X-Doctor-Token': token }
    })
    assert.equal(authRes.status, 200)
    const bodyText = await authRes.text()
    assert.ok(!bodyText.includes('SECRET_NOISE_KEY'))
    assert.ok(!bodyText.includes('XYZ12345'))
    assert.ok(!bodyText.includes('5519999994321'))

    // 3. POST sem X-CSRF-Token -> 403
    const noCsrf = await fetch(`${baseUrl}/api/wipe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Doctor-Token': token },
      body: JSON.stringify({ confirm: true })
    })
    assert.equal(noCsrf.status, 403)

    // 4. POST com Origin externa -> 403
    const badOrigin = await fetch(`${baseUrl}/api/wipe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Doctor-Token': token,
        'X-CSRF-Token': '1',
        Origin: 'https://evil.example.com'
      },
      body: JSON.stringify({ confirm: true })
    })
    assert.equal(badOrigin.status, 403)

    // Corpos inválidos de clientes não autenticados não chegam ao parser.
    const unauthBody = await fetch(`${baseUrl}/api/wipe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{broken'
    })
    assert.equal(unauthBody.status, 401)

    // O painel não aceita compressão de requisições, mesmo com token.
    const compressed = await fetch(`${baseUrl}/api/wipe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'X-Doctor-Token': token,
        'X-CSRF-Token': '1'
      },
      body: '{}'
    })
    assert.equal(compressed.status, 415)

    // 5. POST sem confirm: true -> 400
    const noConfirm = await fetch(`${baseUrl}/api/wipe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Doctor-Token': token,
        'X-CSRF-Token': '1'
      },
      body: JSON.stringify({})
    })
    assert.equal(noConfirm.status, 400)
  } finally {
    await new Promise((r) => server.close(r))
  }

  // Modo somente diagnóstico bloqueia POST mesmo com token e CSRF
  const diagMgr = new SessionManager({ ...dirs, logLevel: 'silent', diagnoseOnly: true })
  const diagApp = createApp({ manager: diagMgr, authToken: token, diagnoseOnly: true, host: '127.0.0.1' })
  const diagServer = await new Promise((resolve) => {
    const s = diagApp.listen(0, '127.0.0.1', () => resolve(s))
  })
  try {
    const blocked = await fetch(`http://127.0.0.1:${diagServer.address().port}/api/wipe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Doctor-Token': token,
        'X-CSRF-Token': '1'
      },
      body: JSON.stringify({ confirm: true })
    })
    assert.equal(blocked.status, 403)
  } finally {
    await new Promise((r) => diagServer.close(r))
  }
})

test('falha ao arquivar sessão não permite exclusão de emergência', async () => {
  const dirs = makeTempDirs()
  try {
    fs.mkdirSync(dirs.sessionDir, { recursive: true })
    const creds = path.join(dirs.sessionDir, 'creds.json')
    fs.writeFileSync(creds, '{}')
    // Destino dentro da própria sessão: rename deve falhar.
    const mgr = new SessionManager({ ...dirs, trashDir: path.join(dirs.sessionDir, 'trash'), logLevel: 'silent' })
    await assert.rejects(() => mgr.wipe({ confirm: true }), /Não foi possível arquivar/)
    assert.equal(fs.existsSync(creds), true)
  } finally {
    fs.rmSync(dirs.base, { recursive: true, force: true })
  }
})


test('Session Doctor usa a biblioteca compartilhada do Viewer', async () => {
  const { BAILEYS_PACKAGE, getBaileys, getBaileysVersion } = await import('../../src/lib/baileys.js')
  assert.equal(BAILEYS_PACKAGE, '@lucasmod/boruto-vk7-baileys')
  assert.equal(getBaileysVersion(), '2.1.0')
  const api = getBaileys()
  for (const fn of ['default', 'fetchLatestBaileysVersion', 'useMultiFileAuthState']) {
    assert.equal(typeof api[fn], 'function', fn)
  }
  assert.equal(typeof api.Browsers.ubuntu, 'function')
})
