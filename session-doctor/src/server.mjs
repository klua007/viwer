import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import express from 'express'

import { ROOT, config, KNOWN_LATEST_WA_VERSION, KNOWN_LATEST_WA_VERSION_INFO, parseVersion } from './config.mjs'
import { SessionManager, normalizePhone } from './session-manager.mjs'

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''))
  const bufB = Buffer.from(String(b || ''))
  if (bufA.length !== bufB.length || bufA.length === 0) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

function isAllowedOrigin(originOrReferer, allowedHosts) {
  if (!originOrReferer) return true // same-origin / non-browser local client with valid token
  try {
    const parsed = new URL(originOrReferer)
    return allowedHosts.has(parsed.hostname)
  } catch {
    return false
  }
}

export function createApp({
  manager,
  authToken = config.authToken,
  diagnoseOnly = manager.diagnoseOnly,
  host = config.host
} = {}) {
  const app = express()
  app.disable('x-powered-by')

  const allowedHosts = new Set(['127.0.0.1', 'localhost', '::1'])
  if (host && host !== '0.0.0.0') allowedHosts.add(host)

  // Security headers on every response
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cache-Control', 'no-store')
    next()
  })

  app.use(express.static(path.join(ROOT, 'public'), { index: 'index.html', etag: false }))

  const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
    manager.log('error', `Falha na rota ${req.method} ${req.path}: ${err?.message || err}`)
    if (!res.headersSent) res.status(500).json({ ok: false, error: String(err?.message || err) })
  })

  // Healthcheck público mínimo (sem dados sensíveis)
  app.get('/healthz', (_req, res) => res.json({ ok: true, status: manager.status, diagnoseOnly }))

  // Proteção de acesso e CSRF para toda API
  app.use('/api', (req, res, next) => {
    const headerToken = req.get('x-doctor-token') || (req.get('authorization') || '').replace(/^Bearer\s+/i, '')
    const queryToken = req.path === '/events' ? String(req.query.token || '') : ''
    const supplied = headerToken || queryToken

    if (!safeEqual(supplied, authToken)) {
      return res.status(401).json({ ok: false, error: 'Não autorizado: token de acesso inválido ou ausente.' })
    }

    const origin = req.get('origin') || req.get('referer')
    if (!isAllowedOrigin(origin, allowedHosts)) {
      return res.status(403).json({ ok: false, error: 'CSRF bloqueado: origem não autorizada.' })
    }

    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const csrfHeader = req.get('x-csrf-token') || req.get('x-requested-with')
      if (!csrfHeader) {
        return res.status(403).json({ ok: false, error: 'CSRF bloqueado: cabeçalho X-CSRF-Token ausente.' })
      }
      if (diagnoseOnly) {
        return res.status(403).json({ ok: false, error: 'Modo somente diagnóstico ativo: alterações bloqueadas.' })
      }
    }
    next()
  })

  // Autenticação e CSRF são verificados antes de consumir o corpo da requisição.
  // Não aceitamos corpos comprimidos: o painel envia apenas JSON comum.
  app.use('/api', express.json({ limit: '512kb', inflate: false }))

  app.get('/api/state', (_req, res) => res.json({ ok: true, state: manager.toJSON() }))

  app.get('/api/doctor', wrap(async (req, res) => {
    const skipNetwork = req.query.skipNetwork === '1'
    const report = await manager.diagnose({ skipNetwork })
    res.json({ ok: true, report })
  }))

  app.get('/api/report', wrap(async (req, res) => {
    const format = req.query.format === 'text' ? 'text' : 'json'
    const skipNetwork = req.query.skipNetwork === '1'
    const report = await manager.exportSanitizedReport(format, { skipNetwork })
    if (format === 'text') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="session-doctor-report-${Date.now()}.txt"`)
      return res.send(report)
    }
    res.json({ ok: true, report })
  }))

  app.get('/api/history', (_req, res) => {
    res.json({ ok: true, history: manager.getHistory(50) })
  })

  // SSE logs em tempo real
  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.flushHeaders?.()

    const send = (event, data) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    send('state', manager.toJSON())

    const onLog = (entry) => send('log', entry)
    const onStatus = (status) => send('status', status)
    manager.on('log', onLog)
    manager.on('status', onStatus)

    req.on('close', () => {
      manager.off('log', onLog)
      manager.off('status', onStatus)
    })
  })

  app.post('/api/start', wrap(async (req, res) => {
    const wipe = Boolean(req.body?.wipe)
    const confirmWipe = Boolean(req.body?.confirm)
    const wipeStore = Boolean(req.body?.wipeStore)
    const phone = normalizePhone(req.body?.phone || '') || null
    if (wipe && !confirmWipe) {
      return res.status(400).json({ ok: false, error: 'Confirmação explícita obrigatória (confirm: true) para apagar a sessão.' })
    }
    if (req.body?.version !== undefined) manager.setVersion(req.body?.version)
    await manager.start({ wipe, confirmWipe, phone, wipeStore })
    res.json({ ok: true, state: manager.toJSON() })
  }))

  app.post('/api/version', wrap(async (req, res) => {
    const raw = req.body?.version
    if (raw !== null && raw !== '' && !parseVersion(raw)) {
      return res.status(400).json({ ok: false, error: 'Formato inválido. Use algo como 2.3000.1048579041' })
    }
    const v = manager.setVersion(raw ?? null)
    res.json({ ok: true, version: v, state: manager.toJSON() })
  }))

  app.get('/api/version', (_req, res) => res.json({
    ok: true,
    current: manager.waVersion,
    override: manager.waVersionOverride,
    knownLatest: KNOWN_LATEST_WA_VERSION,
    knownLatestInfo: KNOWN_LATEST_WA_VERSION_INFO
  }))

  app.post('/api/stop', wrap(async (req, res) => {
    await manager.stop({ logout: Boolean(req.body?.logout) })
    res.json({ ok: true, state: manager.toJSON() })
  }))

  app.post('/api/wipe', wrap(async (req, res) => {
    if (!req.body?.confirm) {
      return res.status(400).json({ ok: false, error: 'Confirmação explícita obrigatória (confirm: true) para apagar/arquivar a sessão.' })
    }
    const result = await manager.wipe({
      purge: Boolean(req.body?.purge),
      wipeStore: Boolean(req.body?.wipeStore),
      confirm: true
    })
    res.json({ ok: true, ...result, state: manager.toJSON() })
  }))

  app.post('/api/pair', wrap(async (req, res) => {
    const phone = normalizePhone(req.body?.phone || '')
    if (!phone || phone.length < 10) {
      return res.status(400).json({ ok: false, error: 'Informe o número com DDI+DDD, só dígitos. Ex.: 5519999999999' })
    }
    const wipe = Boolean(req.body?.wipe)
    if (wipe && !req.body?.confirm) {
      return res.status(400).json({ ok: false, error: 'Confirmação explícita obrigatória para redefinir a sessão antes do pareamento.' })
    }
    manager.pendingPhone = phone
    manager.pairingCode = null
    if (!manager.sock || manager.status === 'open') {
      await manager.start({ wipe, confirmWipe: Boolean(req.body?.confirm), phone })
    } else {
      manager.log('info', `Código de pareamento será pedido para número autorizado na próxima janela de conexão.`)
    }
    res.json({ ok: true, state: manager.toJSON() })
  }))

  app.get('/api/download', wrap(async (req, res) => {
    if (req.query.confirm !== '1') {
      return res.status(400).json({ ok: false, error: 'Exportação de credenciais exige confirmação explícita (?confirm=1).' })
    }
    const buf = await manager.zip()
    res.setHeader('Content-Type', 'application/zip')
    res.setHeader('Content-Disposition', `attachment; filename="session-${Date.now()}.zip"`)
    res.send(buf)
  }))

  app.get('/api/nettest', wrap(async (req, res) => {
    const net = await manager.netTest(req.query.force === '1')
    res.json({ ok: true, net })
  }))

  app.get('/api/trash', wrap(async (_req, res) => res.json({ ok: true, items: await manager.listTrash() })))
  app.delete('/api/trash', wrap(async (req, res) => {
    if (!req.body?.confirm && req.query.confirm !== '1') {
      return res.status(400).json({ ok: false, error: 'Confirmação explícita obrigatória para esvaziar a lixeira.' })
    }
    res.json({ ok: true, ...(await manager.purgeTrash({ confirm: true })) })
  }))

  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api/')) return next()
    const index = path.join(ROOT, 'public', 'index.html')
    if (fs.existsSync(index)) return res.sendFile(index)
    next()
  })

  return app
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const manager = new SessionManager({
    sessionDir: process.env.SESSION_DIR ? path.resolve(process.env.SESSION_DIR) : config.sessionDir,
    phone: process.env.WA_PHONE || null,
    diagnoseOnly: config.diagnoseOnly
  })

  const app = createApp({ manager, authToken: config.authToken, diagnoseOnly: config.diagnoseOnly, host: config.host })
  const server = app.listen(config.port, config.host, () => {
    const baseUrl = `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}`
    console.log('')
    console.log('┌──────────────────────────────────────────────────────────────┐')
    console.log('│  Session Doctor PRO — WhatsApp (Baileys)                     │')
    console.log('└──────────────────────────────────────────────────────────────┘')
    console.log(`  lib          : @boruto_vk7/baileys ${manager.libVersion}`)
    console.log(`  node         : ${process.version}`)
    console.log(`  modo         : ${manager.diagnoseOnly ? 'SOMENTE DIAGNÓSTICO (leitura)' : 'interativo autorizado'}`)
    console.log(`  pasta sessão : ${manager.sessionDir}`)
    console.log(`  painel seguro: ${baseUrl}/#token=${config.authToken}`)
    console.log('')
    manager.log('info', 'Session Doctor PRO iniciado em localhost com proteção de token e CSRF.')
  })

  process.on('SIGINT', () => {
    manager.log('warn', 'Encerrando…')
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 2000).unref()
  })
}
