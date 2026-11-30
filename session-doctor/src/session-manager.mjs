import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { access, chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import dns from 'node:dns/promises'
import net from 'node:net'
import tls from 'node:tls'
import path from 'node:path'
import process from 'node:process'

import { Boom } from '@hapi/boom'
import {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeWASocket,
  useMultiFileAuthState
} from '@boruto_vk7/baileys'
import pino from 'pino'
import QRCode from 'qrcode'
import qrcodeTerminal from 'qrcode-terminal'
import { zipSync, strToU8 } from 'fflate'

import {
  ROOT,
  KNOWN_SESSION_DIRS,
  LEFTOVER_FILES,
  KNOWN_LATEST_WA_VERSION,
  KNOWN_LATEST_WA_VERSION_INFO,
  parseVersion,
  config,
  DISCONNECT_HELP,
  STATUS_LABEL
} from './config.mjs'

qrcodeTerminal.setErrorLevel('L')

function statusCodeOf(error) {
  if (!error) return undefined
  const boom = error instanceof Boom ? error : new Boom(error?.message || String(error), {
    statusCode: error?.output?.statusCode ?? error?.statusCode ?? error?.data?.statusCode
  })
  const code = boom.output?.statusCode
  return Number.isFinite(code) && code > 0 ? code : undefined
}

export function normalizePhone(input) {
  const digits = String(input || '').replace(/\D/g, '')
  if (!digits) return ''
  if (digits.length <= 11 && digits.startsWith('0')) return digits.slice(1)
  return digits
}

/** Mascara identificadores/telefones para evitar exposição em relatórios/logs */
export function maskIdentifier(value) {
  const text = String(value || '')
  if (!text) return '—'
  const [userPart, domainPart] = text.split('@')
  const digits = userPart.replace(/:.*$/, '')
  if (digits.length <= 4) return domainPart ? `***@${domainPart}` : '***'
  const masked = `${'*'.repeat(Math.max(3, digits.length - 4))}${digits.slice(-4)}`
  return domainPart ? `${masked}@${domainPart}` : masked
}

/** Sanitiza mensagens de log removendo possíveis códigos de pareamento/tokens */
export function sanitizeLogMessage(msg) {
  return String(msg || '')
    .replace(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/g, '****-****')
    .replace(/([A-Za-z0-9+/]{32,}={0,2})/g, '[REDACTED]')
}

export class SessionManager extends EventEmitter {
  #logs = []
  #history = []
  #timers = new Set()
  #netCache = null

  constructor(opts = {}) {
    super()
    this.sessionDir = path.resolve(opts.sessionDir || config.sessionDir)
    this.trashDir = path.resolve(opts.trashDir || config.trashDir)
    this.historyFile = path.resolve(opts.historyFile || config.historyFile)
    this.diagnoseOnly = Boolean(opts.diagnoseOnly ?? config.diagnoseOnly)
    this.autoWipeOnLogout = opts.autoWipeOnLogout ?? config.autoWipeOnLogout
    this.maxReconnectAttempts = opts.maxReconnectAttempts ?? config.maxReconnectAttempts
    this.qrTimeout = opts.qrTimeout ?? config.qrTimeout
    this.browserName = opts.browserName ?? config.browserName
    this.logLevel = opts.logLevel ?? config.logLevel
    this.waVersionOverride = parseVersion(opts.version) || config.waVersion || null

    this.sock = null
    this.saveCreds = null
    this.status = 'idle'
    this.statusDetail = ''
    this.me = null
    this.registered = false
    this.qr = null
    this.qrDataUrl = null
    this.qrAt = 0
    this.qrSeq = 0
    this.pairingCode = null
    this.pendingPhone = opts.phone || null
    this.waVersion = null
    this.reconnectAttempts = 0
    this.userStopped = true
    this.startedAt = 0
    this.connectedAt = 0
    this.libVersion = (() => {
      try {
        return JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/@boruto_vk7/baileys/package.json'), 'utf8')).version
      } catch {
        return 'desconhecida'
      }
    })()

    this.#loadHistorySync()
  }

  /* ------------------------------------------------------------- histórico */

  #loadHistorySync() {
    try {
      if (fs.existsSync(this.historyFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'))
        if (Array.isArray(parsed)) this.#history = parsed.slice(-100)
      }
    } catch {
      this.#history = []
    }
  }

  async recordHistory(action, detail = '', outcome = 'ok') {
    const entry = {
      at: new Date().toISOString(),
      action: String(action),
      outcome: String(outcome),
      detail: sanitizeLogMessage(detail).slice(0, 240)
    }
    this.#history.push(entry)
    if (this.#history.length > 100) this.#history.splice(0, this.#history.length - 100)
    try {
      await mkdir(path.dirname(this.historyFile), { recursive: true })
      const tmp = `${this.historyFile}.${process.pid}.tmp`
      await writeFile(tmp, JSON.stringify(this.#history, null, 2), { mode: 0o600 })
      await rename(tmp, this.historyFile)
    } catch {
      /* falha ao gravar histórico não interrompe operação */
    }
    this.emit('history', entry)
    return entry
  }

  getHistory(limit = 50) {
    return this.#history.slice(-limit).reverse()
  }

  /* ------------------------------------------------------------------ logs */

  log(level, msg, extra) {
    const entry = { ts: Date.now(), level, msg: String(msg), extra }
    this.#logs.push(entry)
    if (this.#logs.length > 600) this.#logs.splice(0, this.#logs.length - 600)
    const line = `[${new Date(entry.ts).toLocaleTimeString('pt-BR')}] ${level.toUpperCase()} ${entry.msg}`
    if (level === 'error') console.error(line)
    else if (this.logLevel !== 'silent') console.log(line)
    this.emit('log', entry)
    return entry
  }

  setStatus(status, detail = '') {
    this.status = status
    this.statusDetail = detail
    this.emit('status', { status, label: STATUS_LABEL[status] || status, detail })
    this.log('status', `${STATUS_LABEL[status] || status}${detail ? ` — ${detail}` : ''}`)
  }

  #later(fn, ms) {
    const t = setTimeout(() => {
      this.#timers.delete(t)
      fn()
    }, ms)
    t.unref?.()
    this.#timers.add(t)
    return t
  }

  #clearTimers() {
    for (const t of this.#timers) clearTimeout(t)
    this.#timers.clear()
  }

  #assertWritableMode(operation) {
    if (this.diagnoseOnly) {
      throw new Error(`Modo somente diagnóstico ativo: operação "${operation}" bloqueada.`)
    }
  }

  /* -------------------------------------------------------- estado em disco */

  async wipe({ purge = false, wipeStore = false, confirm = false } = {}) {
    this.#assertWritableMode('redefinir sessão')
    if (!confirm) {
      throw new Error('Confirmação explícita obrigatória (confirm: true) para remover/arquivar a sessão.')
    }
    await this.#killSocket()

    const removed = []
    if (fs.existsSync(this.sessionDir)) {
      if (purge) {
        await rm(this.sessionDir, { recursive: true, force: true })
        removed.push(this.sessionDir)
        this.log('warn', `Pasta de sessão apagada definitivamente: ${this.sessionDir}`)
      } else {
        await mkdir(this.trashDir, { recursive: true, mode: 0o700 })
        const dest = path.join(this.trashDir, `session-${Date.now()}`)
        try {
          await rename(this.sessionDir, dest)
          removed.push(dest)
          this.log('warn', `Sessão velha movida para a lixeira: ${dest}`)
        } catch {
          await rm(this.sessionDir, { recursive: true, force: true })
          removed.push(this.sessionDir)
          this.log('warn', `Não deu pra mover; pasta apagada: ${this.sessionDir}`)
        }
      }
    } else {
      this.log('info', `Nada pra apagar — ${this.sessionDir} não existe.`)
    }

    if (wipeStore) {
      for (const f of LEFTOVER_FILES) {
        const p = path.join(ROOT, f)
        if (fs.existsSync(p)) {
          await rm(p, { force: true })
          removed.push(p)
          this.log('warn', `Removido resíduo: ${f}`)
        }
      }
    }

    this.registered = false
    this.me = null
    this.qr = null
    this.qrDataUrl = null
    this.qrAt = 0
    this.pairingCode = null
    await this.recordHistory('session-reset', purge ? 'exclusão definitiva confirmada' : 'movida para .trash confirmada', 'ok')
    this.log('success', 'Estado limpo. Agora o Baileys vai pedir pareamento autorizado (QR ou código).')
    return { removed, sessionDir: this.sessionDir }
  }

  async listTrash() {
    if (!fs.existsSync(this.trashDir)) return []
    const items = await readdir(this.trashDir, { withFileTypes: true })
    const out = []
    for (const it of items) {
      const p = path.join(this.trashDir, it.name)
      const s = await stat(p).catch(() => null)
      out.push({ name: it.name, path: p, mtime: s?.mtimeMs || 0 })
    }
    return out.sort((a, b) => b.mtime - a.mtime)
  }

  async purgeTrash({ confirm = false } = {}) {
    this.#assertWritableMode('esvaziar lixeira')
    if (!confirm) throw new Error('Confirmação explícita obrigatória para esvaziar a lixeira.')
    if (fs.existsSync(this.trashDir)) await rm(this.trashDir, { recursive: true, force: true })
    await this.recordHistory('trash-purge', 'lixeira esvaziada', 'ok')
    this.log('info', 'Lixeira esvaziada.')
    return { ok: true }
  }

  /** Gera um .zip com a pasta de sessão (exige modo não-diagnóstico) */
  async zip() {
    this.#assertWritableMode('exportar credenciais')
    if (!fs.existsSync(this.sessionDir)) throw new Error('A pasta de sessão não existe ainda.')
    const files = {}
    const walk = async (dir, base = '') => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        const rel = base ? `${base}/${entry.name}` : entry.name
        if (entry.isDirectory()) await walk(full, rel)
        else files[rel] = strToU8(await readFile(full, 'utf8'))
      }
    }
    await walk(this.sessionDir)
    if (!Object.keys(files).length) throw new Error('A pasta de sessão está vazia.')
    await this.recordHistory('session-export-zip', `${Object.keys(files).length} arquivo(s)`, 'ok')
    return Buffer.from(zipSync(files, { level: 6 }))
  }

  /* ------------------------------------------------------------- conexão WA */

  async start({ wipe = false, phone = null, wipeStore = false, confirmWipe = false } = {}) {
    this.#assertWritableMode('iniciar conexão')
    if (wipe && !confirmWipe) {
      throw new Error('Para apagar a sessão antes de reconectar é necessária confirmação explícita (confirmWipe: true).')
    }
    if (this.sock) await this.#killSocket()
    this.#clearTimers()
    this.userStopped = false
    this.reconnectAttempts = 0
    this.pairingCode = null
    if (phone) this.pendingPhone = normalizePhone(phone)

    if (wipe) {
      this.log('info', 'Modo "recriar do zero": arquivando sessão antiga antes de conectar.')
      await this.wipe({ wipeStore, confirm: true })
    }
    await this.recordHistory('connection-start', phone ? 'pareamento por número' : 'conexão/QR', 'ok')
    await this.#connect()
  }

  setVersion(input) {
    this.#assertWritableMode('alterar versão WA')
    this.waVersionOverride = input === null || input === '' ? null : parseVersion(input)
    this.log('info', this.waVersionOverride
      ? `Versão do WA Web travada em ${this.waVersionOverride.join('.')}`
      : 'Versão do WA Web voltou para o modo automático')
    void this.recordHistory('set-wa-version', this.waVersionOverride ? this.waVersionOverride.join('.') : 'auto', 'ok')
    return this.waVersionOverride
  }

  async stop({ logout = false } = {}) {
    if (logout) this.#assertWritableMode('logout remoto')
    this.userStopped = true
    this.#clearTimers()
    if (logout && this.sock && this.status === 'open') {
      try {
        await this.sock.logout()
        this.log('warn', 'logout() enviado — o dispositivo foi removido do seu WhatsApp.')
        await this.recordHistory('logout', 'sessão encerrada no aparelho', 'ok')
      } catch (e) {
        this.log('error', `Falha no logout: ${e?.message || e}`)
        await this.recordHistory('logout', e?.message || 'erro', 'error')
      }
    }
    await this.#killSocket()
    this.setStatus('idle', 'parado manualmente')
  }

  async #killSocket() {
    const sock = this.sock
    this.sock = null
    if (!sock) return
    try {
      sock.ev.removeAllListeners('connection.update')
      sock.ev.removeAllListeners('creds.update')
      await sock.end()
    } catch {
      try {
        sock.ws?.close()
      } catch {
        /* noop */
      }
    }
  }

  async #connect() {
    this.setStatus('starting')
    this.startedAt = Date.now()

    if (this.waVersionOverride) {
      this.waVersion = this.waVersionOverride
      this.log('info', `WhatsApp Web version (forçada): ${this.waVersion.join('.')}`)
    } else {
      try {
        const { version, isLatest } = await fetchLatestBaileysVersion()
        this.waVersion = version
        this.log('info', `WhatsApp Web version: ${version.join('.')}${isLatest ? '' : ' (padrão da lib — pode estar defasada)'}`)
      } catch (e) {
        this.log('warn', `Não consegui buscar a versão do WA Web (${e?.message || e}).`)
      }
      if (!this.waVersion || this.waVersion.join('.') === KNOWN_LATEST_WA_VERSION_INFO.forkFallback.join('.')) {
        this.waVersion = KNOWN_LATEST_WA_VERSION
        this.log('info', `Usando a versão mais recente conhecida do WA Web: ${this.waVersion.join('.')}`)
      }
    }

    await mkdir(this.sessionDir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') await chmod(this.sessionDir, 0o700).catch(() => {})
    const { state, saveCreds } = await useMultiFileAuthState(this.sessionDir)
    this.saveCreds = saveCreds
    this.registered = !!state.creds.registered
    this.me = state.creds.me || null

    if (this.registered) {
      this.log('info', `Credenciais existentes (registered=true) em ${this.sessionDir}.`)
    } else {
      this.log('info', `Sem sessão registrada em ${this.sessionDir} → iniciando pareamento autorizado.`)
    }

    const logger = pino({ level: this.logLevel })
    const sock = makeWASocket({
      version: this.waVersion,
      auth: state,
      logger,
      printQRInTerminal: true,
      browser: Browsers.ubuntu(this.browserName),
      qrTimeout: this.qrTimeout,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      emitOwnEvents: false,
      fireInitQueries: false
    })

    this.sock = sock

    sock.ev.on('creds.update', async () => {
      try {
        await saveCreds()
      } catch (e) {
        this.log('error', `Não consegui salvar as creds em disco: ${e?.message || e}`)
      }
      this.registered = !!sock.authState.creds.registered
      if (sock.authState.creds.me) this.me = sock.authState.creds.me
    })

    sock.ev.on('connection.update', (update) => this.#onConnectionUpdate(update, sock))

    return sock
  }

  async #onConnectionUpdate(update, sock) {
    if (this.sock !== sock) return

    const { connection, lastDisconnect, qr, isNewLogin, receivedPendingNotifications } = update

    if (qr) {
      this.qr = qr
      this.qrSeq += 1
      this.qrAt = Date.now()
      try {
        this.qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 360, errorCorrectionLevel: 'L' })
      } catch (e) {
        this.log('error', `Falha ao renderizar o QR: ${e?.message || e}`)
      }
      this.setStatus('qr', `QR #${this.qrSeq} — abra o WhatsApp → Aparelhos conectados → Conectar aparelho`)
      try {
        qrcodeTerminal.generate(qr, { small: true })
      } catch {
        /* noop */
      }
      this.#later(() => {
        const age = Date.now() - this.qrAt
        if (this.status === 'qr' && age > this.qrTimeout + 5000) {
          this.log('warn', 'QR expirou sem ser escaneado. Aguardando o Baileys gerar outro…')
        }
      }, this.qrTimeout + 6000)
    }

    if (isNewLogin) {
      this.pairingCode = null
      this.log('success', 'Pareamento aceito pelo celular! Reiniciando a conexão para completar o login…')
    }

    if (connection === 'connecting') {
      if (!sock.authState?.creds?.registered) {
        this.setStatus(this.pendingPhone ? 'pairing' : 'connecting', 'abrindo canal de pareamento…')
        if (this.pendingPhone && !this.pairingCode) {
          this.#later(async () => {
            if (this.sock !== sock || !this.pendingPhone) return
            try {
              const code = await sock.requestPairingCode(this.pendingPhone)
              this.pairingCode = code
              this.setStatus('pairing', 'Código de pareamento emitido — digite no celular.')
              this.log('success', `🔢 Código de pareamento emitido para ${maskIdentifier(this.pendingPhone)}`)
            } catch (e) {
              this.log('error', `Falha ao pedir o código de pareamento: ${e?.message || e}`)
              this.pendingPhone = null
            }
          }, 1800)
        }
      } else {
        this.setStatus('connecting', 'autenticando com as creds existentes…')
      }
      return
    }

    if (connection === 'open') {
      this.reconnectAttempts = 0
      this.connectedAt = Date.now()
      this.registered = true
      this.me = sock.user || sock.authState?.creds?.me || this.me
      this.qr = null
      this.qrDataUrl = null
      this.pairingCode = null
      this.pendingPhone = null
      this.setStatus('open', this.me?.id ? `conectado como ${maskIdentifier(this.me.id)}` : 'conectado')
      await this.recordHistory('connected', `sessão ativa (${maskIdentifier(this.me?.id)})`, 'ok')
      this.log('success', `✅ Sessão ativa e salva em ${this.sessionDir}`)
      if (receivedPendingNotifications) this.log('info', 'Havia notificações pendentes sendo sincronizadas.')
      return
    }

    if (connection === 'close') {
      await this.#onClose(lastDisconnect?.error)
    }
  }

  async #onClose(error) {
    const code = statusCodeOf(error)
    const info = code ? DISCONNECT_HELP[code] : null
    const msg = error?.message || String(error || 'motivo não informado')

    this.log('warn', `Conexão fechada${code ? ` (código ${code})` : ''}: ${info?.label || msg}`)
    if (info?.hint) this.log('info', `💡 ${info.hint}`)
    await this.recordHistory('disconnected', `código ${code || 'n/d'}: ${info?.label || msg}`, 'warn')

    if (this.userStopped) {
      this.setStatus('idle', 'parado')
      return
    }

    if (info?.action === 'require-repair') {
      this.setStatus('loggedOut', 'sessão inválida/revogada — confirme redefinição assistida para parear novamente')
      return
    }

    if (info?.action === 'stop') {
      this.setStatus('error', 'conflito de sessão: outro processo está usando as mesmas creds')
      return
    }

    if (code === 408 && this.qrSeq === 0) {
      const netRes = await this.netTest()
      if (!netRes.ok) {
        this.log('error', '⛔ Não consigo abrir conexão com web.whatsapp.com a partir desta máquina.')
        if (this.reconnectAttempts >= 2) {
          this.userStopped = true
          await this.#killSocket()
          this.setStatus('error', 'sem rota até o WhatsApp nesta máquina (rode o diagnóstico)')
          return
        }
      }
    }

    this.#reconnect()
  }

  #reconnect(baseDelay = 1500) {
    this.reconnectAttempts += 1
    if (this.reconnectAttempts > this.maxReconnectAttempts) {
      this.setStatus('error', `desisti depois de ${this.maxReconnectAttempts} tentativas`)
      this.log('error', 'Limite de reconexões atingido. Rode o diagnóstico e confira internet/versão da lib.')
      return
    }
    const delayMs = Math.min(30_000, baseDelay * 2 ** (this.reconnectAttempts - 1))
    this.setStatus('connecting', `reconectando em ${(delayMs / 1000).toFixed(1)}s (tentativa ${this.reconnectAttempts})`)
    this.#later(() => {
      if (!this.userStopped) this.#connect().catch((e) => this.log('error', `Erro ao reconectar: ${e?.message || e}`))
    }, delayMs)
  }

  /* ------------------------------------------------------------ teste de rede */

  async netTest(force = false) {
    if (!force && this.#netCache && Date.now() - this.#netCache.at < 60_000) return this.#netCache

    const host = 'web.whatsapp.com'
    const port = 443
    const out = { at: Date.now(), host, dns: null, tcp: false, tls: false, ms: 0, error: null, ok: false }
    const t0 = Date.now()

    try {
      const addrs = await Promise.race([
        dns.lookup(host, { all: true }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('DNS timeout (8s)')), 8000))
      ])
      out.dns = addrs.map((a) => a.address)
    } catch (e) {
      out.error = `DNS falhou: ${e.message}`
      out.ms = Date.now() - t0
      this.#netCache = out
      this.log('error', out.error)
      return out
    }

    const target = out.dns.find((a) => !a.includes(':')) || out.dns[0]
    await new Promise((resolve) => {
      const sock = net.connect({ host: target, port, timeout: 8000 })
      sock.once('connect', () => {
        out.tcp = true
        sock.destroy()
        resolve()
      })
      sock.once('timeout', () => {
        out.error = `TCP ${target}:${port} timeout (8s) — porta 443 bloqueada`
        sock.destroy()
        resolve()
      })
      sock.once('error', (e) => {
        out.error = `TCP ${target}:${port} falhou: ${e.message}`
        resolve()
      })
    })

    if (out.tcp) {
      await new Promise((resolve) => {
        const sock = tls.connect({ host: target, port, servername: host, timeout: 10_000, rejectUnauthorized: true })
        sock.once('secureConnect', () => {
          out.tls = true
          sock.destroy()
          resolve()
        })
        sock.once('timeout', () => {
          out.error = `TLS handshake timeout com ${host} — proxy/firewall bloqueando`
          sock.destroy()
          resolve()
        })
        sock.once('error', (e) => {
          out.error = `TLS falhou: ${e.message}`
          resolve()
        })
      })
    }

    out.ok = out.tcp && out.tls
    out.ms = Date.now() - t0
    this.#netCache = out
    this.log(out.ok ? 'info' : 'error', out.ok
      ? `Rede OK: ${host} respondeu TLS em ${out.ms}ms`
      : `Rede PROBLEMÁTICA: ${out.error || 'sem TLS'}`)
    return out
  }

  /* ------------------------------------------------------------ diagnóstico */

  async diagnose({ skipNetwork = false } = {}) {
    const problems = []
    const scopes = [...new Set([ROOT, path.dirname(this.sessionDir)])]
    const dirInfo = await inspectDir(this.sessionDir)
    const permInfo = await inspectPermissions(this.sessionDir)

    if (!permInfo.readable || !permInfo.writable) {
      problems.push({
        severity: 'error',
        title: 'Permissões insuficientes na pasta de sessão',
        detail: `${this.sessionDir} (leitura=${permInfo.readable}, escrita=${permInfo.writable})`,
        fix: 'Ajuste permissões da pasta (chmod 700 session/).'
      })
    } else if (permInfo.worldAccessible) {
      problems.push({
        severity: 'warn',
        title: 'Permissões permissivas demais na pasta de sessão',
        detail: `Modo POSIX atual (${permInfo.modeOctal}) permite leitura por outros usuários.`,
        fix: 'Execute: chmod 700 session/ && chmod 600 session/*'
      })
    }

    if (!dirInfo.exists || dirInfo.files === 0) {
      problems.push({
        severity: 'ok',
        title: 'Nenhuma sessão gravada aqui',
        detail: `${this.sessionDir} ${dirInfo.exists ? 'existe mas está vazia' : 'não existe'} → pronto para novo pareamento autorizado.`,
        fix: 'Use o pareamento por QR Code ou código de pareamento.'
      })
    } else if (dirInfo.credsError) {
      problems.push({
        severity: 'error',
        title: 'Arquivo creds.json corrompido',
        detail: dirInfo.credsError,
        fix: 'Execute redefinição assistida (com confirmação) e pareie novamente.'
      })
    } else if (!dirInfo.creds) {
      problems.push({
        severity: 'error',
        title: 'Pasta de sessão incompleta ou corrompida (sem creds.json)',
        detail: `Existem ${dirInfo.files} arquivos de chave sem creds.json.`,
        fix: 'Execute redefinição assistida e pareie novamente.'
      })
    } else if (!dirInfo.creds.noiseKey || !dirInfo.creds.signedIdentityKey) {
      problems.push({
        severity: 'error',
        title: 'Credenciais incompletas em creds.json',
        detail: 'Chaves criptográficas essenciais ausentes (noiseKey/signedIdentityKey).',
        fix: 'Execute redefinição assistida e pareie novamente.'
      })
    } else if (dirInfo.creds.registered) {
      problems.push({
        severity: 'warn',
        title: 'creds.json indica sessão registrada (registered=true)',
        detail:
          `Conta associada: ${dirInfo.creds.meMasked || 'desconhecida'}. ` +
          'Se o aparelho foi removido no celular, o servidor responderá 401 (loggedOut) até novo pareamento.',
        fix: 'Se estiver em loop 401, use a redefinição assistida e escaneie um QR novo.'
      })
    }

    const others = await findOtherSessionDirs(this.sessionDir, scopes)
    if (others.length) {
      problems.push({
        severity: 'warn',
        title: `Conflito potencial: ${others.length} outra(s) pasta(s) de sessão detectada(s)`,
        detail: others.map((o) => `${o.path} (${o.files} arquivos, registered=${o.registered})`).join('\n'),
        fix: 'Confirme qual diretório o bot principal utiliza para evitar conflito de sessão.'
      })
    }

    for (const f of LEFTOVER_FILES) {
      const p = scopes.map((scope) => path.join(scope, f)).find((cand) => fs.existsSync(cand))
      if (p) {
        problems.push({
          severity: 'info',
          title: `Resíduo de sessão encontrado: ${f}`,
          detail: 'Pode manter estado antigo caso o bot use store em arquivo único.',
          fix: `Se necessário, arquive/remova ${f} com o bot parado.`
        })
      }
    }

    if (this.waVersion && this.waVersion.join('.') === KNOWN_LATEST_WA_VERSION_INFO.forkFallback.join('.') && !this.waVersionOverride) {
      problems.push({
        severity: 'info',
        title: `Versão do WhatsApp Web defasada (${this.waVersion.join('.')})`,
        detail: `A mais recente conhecida é ${KNOWN_LATEST_WA_VERSION.join('.')}.`,
        fix: `Configure WA_VERSION=${KNOWN_LATEST_WA_VERSION.join('.')}`
      })
    }

    if (Number(process.versions.node.split('.')[0]) < 20) {
      problems.push({
        severity: 'error',
        title: `Node ${process.versions.node} incompatível`,
        detail: 'Baileys exige Node >= 20.',
        fix: 'Atualize para Node.js LTS 20 ou 22.'
      })
    }

    const netRes = skipNetwork
      ? { skipped: true, ok: true, ms: 0 }
      : await this.netTest()

    if (!netRes.ok && !netRes.skipped) {
      problems.unshift({
        severity: 'error',
        title: '⛔ Sem rota até web.whatsapp.com (porta 443)',
        detail: `${netRes.error || 'falha desconhecida'}`,
        fix: 'Libere saída TCP 443 para *.whatsapp.com e *.whatsapp.net.'
      })
    }

    const hasError = problems.some((p) => p.severity === 'error')
    const hasWarn = problems.some((p) => p.severity === 'warn')
    const health = hasError ? 'error' : hasWarn ? 'warning' : 'healthy'

    await this.recordHistory('diagnose', `saúde=${health}, problemas=${problems.length}`, hasError ? 'error' : 'ok')

    return {
      at: Date.now(),
      health,
      diagnoseOnly: this.diagnoseOnly,
      node: process.version,
      lib: this.libVersion,
      waVersion: this.waVersion,
      net: netRes,
      permissions: permInfo,
      sessionDir: this.sessionDir,
      dir: dirInfo,
      others,
      problems,
      runtime: {
        status: this.status,
        statusLabel: STATUS_LABEL[this.status] || this.status,
        reconnectAttempts: this.reconnectAttempts,
        autoWipeOnLogout: this.autoWipeOnLogout
      }
    }
  }

  /** Exporta relatório completamente sanitizado (sem chaves, tokens ou telefones completos). */
  async exportSanitizedReport(format = 'json', { skipNetwork = false } = {}) {
    const report = await this.diagnose({ skipNetwork })
    const sanitized = {
      generatedAt: new Date(report.at).toISOString(),
      health: report.health,
      diagnoseOnly: report.diagnoseOnly,
      node: report.node,
      baileysLib: report.lib,
      waVersion: report.waVersion,
      permissions: report.permissions,
      sessionSummary: {
        exists: report.dir.exists,
        files: report.dir.files,
        totalBytes: report.dir.totalBytes,
        registered: report.dir.creds?.registered ?? false,
        account: report.dir.creds?.meMasked ?? null,
        hasNoiseKey: report.dir.creds?.noiseKey ?? false,
        hasSignedIdentityKey: report.dir.creds?.signedIdentityKey ?? false,
        credsError: report.dir.credsError
      },
      conflictsCount: report.others.length,
      problems: report.problems,
      network: report.net,
      recentHistory: this.getHistory(20)
    }

    if (format === 'text') {
      const lines = [
        '=== SESSION DOCTOR PRO — RELATÓRIO SANITIZADO ===',
        `Data: ${sanitized.generatedAt}`,
        `Saúde: ${sanitized.health.toUpperCase()}`,
        `Node: ${sanitized.node} | Baileys: ${sanitized.baileysLib}`,
        `Sessão: existe=${sanitized.sessionSummary.exists}, arquivos=${sanitized.sessionSummary.files}, registrada=${sanitized.sessionSummary.registered}, conta=${sanitized.sessionSummary.account || '—'}`,
        `Permissões: leitura=${sanitized.permissions.readable}, escrita=${sanitized.permissions.writable}, modo=${sanitized.permissions.modeOctal || 'n/a'}`,
        '',
        '--- Diagnósticos ---',
        ...sanitized.problems.map((p) => `[${p.severity.toUpperCase()}] ${p.title}\n  ${p.detail}\n  -> ${p.fix}`),
        '',
        '--- Histórico recente ---',
        ...sanitized.recentHistory.map((h) => `${h.at} [${h.outcome}] ${h.action}: ${h.detail}`)
      ]
      return lines.join('\n')
    }
    return sanitized
  }

  /* ----------------------------------------------------------------- estado */

  toJSON() {
    return {
      status: this.status,
      statusLabel: STATUS_LABEL[this.status] || this.status,
      statusDetail: this.statusDetail,
      diagnoseOnly: this.diagnoseOnly,
      sessionDir: this.sessionDir,
      libVersion: this.libVersion,
      waVersion: this.waVersion,
      waVersionOverride: this.waVersionOverride,
      knownLatestWaVersion: KNOWN_LATEST_WA_VERSION,
      me: this.me ? { id: maskIdentifier(this.me.id), name: this.me.name ? '[OK]' : null } : null,
      registered: this.registered,
      qr: this.qrDataUrl,
      qrRaw: this.qr,
      qrAt: this.qrAt,
      qrSeq: this.qrSeq,
      qrTimeout: this.qrTimeout,
      pairingCode: this.pairingCode ? `${this.pairingCode.slice(0, 4)}-${this.pairingCode.slice(4)}` : null,
      pendingPhone: this.pendingPhone ? maskIdentifier(this.pendingPhone) : null,
      reconnectAttempts: this.reconnectAttempts,
      maxReconnectAttempts: this.maxReconnectAttempts,
      autoWipeOnLogout: this.autoWipeOnLogout,
      net: this.#netCache,
      running: !!this.sock,
      startedAt: this.startedAt,
      connectedAt: this.connectedAt,
      logs: this.#logs.slice(-150).map((l) => ({ ...l, msg: sanitizeLogMessage(l.msg) })),
      history: this.getHistory(30)
    }
  }
}

/* ------------------------------------------------------------- utilidades */

async function inspectPermissions(dir) {
  if (!fs.existsSync(dir)) {
    const parent = path.dirname(dir)
    const writable = await access(parent, fs.constants.W_OK).then(() => true).catch(() => false)
    return { exists: false, readable: true, writable, worldAccessible: false, modeOctal: null }
  }
  const readable = await access(dir, fs.constants.R_OK).then(() => true).catch(() => false)
  const writable = await access(dir, fs.constants.W_OK).then(() => true).catch(() => false)
  let worldAccessible = false
  let modeOctal = null
  if (process.platform !== 'win32') {
    const st = await stat(dir).catch(() => null)
    if (st) {
      const mode = st.mode & 0o777
      modeOctal = `0${mode.toString(8)}`
      worldAccessible = (mode & 0o077) !== 0
    }
  }
  return { exists: true, readable, writable, worldAccessible, modeOctal }
}

async function inspectDir(dir) {
  const out = { path: dir, exists: false, files: 0, entries: [], totalBytes: 0, creds: null, credsError: null }
  if (!fs.existsSync(dir)) return out
  out.exists = true

  const walk = async (d, base = '') => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name)
      const rel = base ? `${base}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walk(full, rel)
      else {
        const s = await stat(full).catch(() => null)
        out.files += 1
        out.totalBytes += s?.size || 0
        out.entries.push({ name: rel, size: s?.size || 0, mtime: s?.mtimeMs || 0 })
      }
    }
  }
  await walk(dir)
  out.entries.sort((a, b) => b.mtime - a.mtime)
  out.entries = out.entries.slice(0, 25)

  const credsPath = path.join(dir, 'creds.json')
  if (fs.existsSync(credsPath)) {
    try {
      const raw = JSON.parse(await readFile(credsPath, 'utf8'))
      // Nunca expõe chaves privadas ou pairingCode bruto no diagnóstico
      out.creds = {
        registered: !!raw.registered,
        meMasked: raw.me?.id ? maskIdentifier(raw.me.id) : null,
        noiseKey: !!raw.noiseKey,
        signedIdentityKey: !!raw.signedIdentityKey,
        advSecretKey: !!raw.advSecretKey,
        hasPairingCode: !!raw.pairingCode,
        firstUnuploadedPreKeyId: raw.firstUnuploadedPreKeyId ?? null,
        mtime: (await stat(credsPath).catch(() => null))?.mtimeMs || 0
      }
    } catch (e) {
      out.credsError = `creds.json ilegível/corrompido: ${e.message}`
    }
  }
  return out
}

async function findOtherSessionDirs(sessionDir, extraScopes = []) {
  const found = []
  const seen = new Set([path.resolve(sessionDir)])

  const consider = async (dir) => {
    const abs = path.resolve(dir)
    if (seen.has(abs)) return
    seen.add(abs)
    if (!fs.existsSync(abs)) return
    const credsPath = path.join(abs, 'creds.json')
    const hasCreds = fs.existsSync(credsPath)
    let entries = 0
    try {
      entries = (await readdir(abs)).length
    } catch {
      return
    }
    if (!hasCreds && entries < 3) return
    let registered = null
    if (hasCreds) {
      try {
        registered = !!JSON.parse(await readFile(credsPath, 'utf8')).registered
      } catch {
        registered = null
      }
    }
    found.push({ path: abs, files: entries, registered })
  }

  for (const name of KNOWN_SESSION_DIRS) await consider(path.join(ROOT, name))

  for (const scope of [...new Set([ROOT, path.dirname(ROOT), path.dirname(sessionDir), ...extraScopes])]) {
    let entries = []
    try {
      entries = await readdir(scope, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      if (['node_modules', '.git', '.trash', 'public', 'src', 'test'].includes(e.name)) continue
      const abs = path.join(scope, e.name)
      if (fs.existsSync(path.join(abs, 'creds.json'))) await consider(abs)
    }
  }
  return found
}
