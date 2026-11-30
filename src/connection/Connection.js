/**
 * @file src/connection/Connection.js
 * @module connection
 *
 * VIEWER CONNECTION ENGINE V2
 *
 * Gerenciador de conexão com o WhatsApp Multi Device via
 * `@lucasmod/boruto-vk7-baileys` com máquina de estados formal:
 *
 *   INITIALIZING -> CONNECTING -> PAIRING -> CONNECTED
 *   CONNECTED -> DISCONNECTED -> RECONNECTING -> CONNECTING
 *   DISCONNECTED -> SESSION_INVALID | AUTHENTICATION_REQUIRED | ERROR | STOPPED
 *
 * Recursos:
 * - Pairing Code e QR Code (quando suportado/configurado);
 * - Reconexão automática com backoff exponencial + jitter;
 * - Proteção contra reconexões infinitas e instabilidade de rede;
 * - Proteção contra sockets duplicados e remoção de listeners antigos;
 * - Gerenciamento explícito de timers (zero timers órfãos);
 * - Detecção de sessão expirada/corrompida sem exclusão silenciosa;
 * - Recuperação após suspensão do dispositivo (Termux/Android doze).
 *
 * Privacidade: nada aqui coleta ou expõe identificadores do aparelho.
 */

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { randomBytes } from 'node:crypto'
import { api, getBundledWaVersion } from '../lib/baileys.js'
import { bus } from '../core/EventBus.js'
import { EVENTS, CONNECTION_STATES } from '../constants.js'
import { createLogger } from '../logger/index.js'
import { sleep } from '../utils/time.js'
import { ensureDirSync, restrictPermissions } from '../utils/fs.js'
import { t } from '../i18n/index.js'

const log = createLogger('CONEXÃO')

export const ConnectionState = CONNECTION_STATES

/** Mapeamento da máquina de estados V2 para o estado legado do Dashboard. */
const LEGACY_STATE_MAP = Object.freeze({
  [ConnectionState.INITIALIZING]: 'connecting',
  [ConnectionState.CONNECTING]: 'connecting',
  [ConnectionState.RECONNECTING]: 'connecting',
  [ConnectionState.PAIRING]: 'pairing',
  [ConnectionState.CONNECTED]: 'open',
  [ConnectionState.DISCONNECTED]: 'close',
  [ConnectionState.SESSION_INVALID]: 'close',
  [ConnectionState.AUTHENTICATION_REQUIRED]: 'close',
  [ConnectionState.ERROR]: 'close',
  [ConnectionState.STOPPED]: 'close',
})

/** Transições válidas na máquina de estados. */
const ALLOWED_TRANSITIONS = Object.freeze({
  [ConnectionState.INITIALIZING]: new Set([
    ConnectionState.CONNECTING,
    ConnectionState.PAIRING,
    ConnectionState.SESSION_INVALID,
    ConnectionState.AUTHENTICATION_REQUIRED,
    ConnectionState.ERROR,
    ConnectionState.STOPPED,
  ]),
  [ConnectionState.CONNECTING]: new Set([
    ConnectionState.PAIRING,
    ConnectionState.CONNECTED,
    ConnectionState.DISCONNECTED,
    ConnectionState.RECONNECTING,
    ConnectionState.SESSION_INVALID,
    ConnectionState.AUTHENTICATION_REQUIRED,
    ConnectionState.ERROR,
    ConnectionState.STOPPED,
  ]),
  [ConnectionState.PAIRING]: new Set([
    ConnectionState.CONNECTING,
    ConnectionState.PAIRING,
    ConnectionState.CONNECTED,
    ConnectionState.DISCONNECTED,
    ConnectionState.RECONNECTING,
    ConnectionState.SESSION_INVALID,
    ConnectionState.AUTHENTICATION_REQUIRED,
    ConnectionState.ERROR,
    ConnectionState.STOPPED,
  ]),
  [ConnectionState.CONNECTED]: new Set([
    ConnectionState.DISCONNECTED,
    ConnectionState.RECONNECTING,
    ConnectionState.CONNECTING,
    ConnectionState.SESSION_INVALID,
    ConnectionState.AUTHENTICATION_REQUIRED,
    ConnectionState.ERROR,
    ConnectionState.STOPPED,
  ]),
  [ConnectionState.RECONNECTING]: new Set([
    ConnectionState.CONNECTING,
    ConnectionState.DISCONNECTED,
    ConnectionState.ERROR,
    ConnectionState.STOPPED,
  ]),
  [ConnectionState.DISCONNECTED]: new Set([
    ConnectionState.RECONNECTING,
    ConnectionState.CONNECTING,
    ConnectionState.SESSION_INVALID,
    ConnectionState.AUTHENTICATION_REQUIRED,
    ConnectionState.ERROR,
    ConnectionState.STOPPED,
  ]),
  [ConnectionState.SESSION_INVALID]: new Set([
    ConnectionState.INITIALIZING,
    ConnectionState.PAIRING,
    ConnectionState.STOPPED,
  ]),
  [ConnectionState.AUTHENTICATION_REQUIRED]: new Set([
    ConnectionState.INITIALIZING,
    ConnectionState.PAIRING,
    ConnectionState.STOPPED,
  ]),
  [ConnectionState.ERROR]: new Set([
    ConnectionState.INITIALIZING,
    ConnectionState.RECONNECTING,
    ConnectionState.CONNECTING,
    ConnectionState.STOPPED,
  ]),
  [ConnectionState.STOPPED]: new Set([ConnectionState.INITIALIZING]),
})

const MAX_PAIRING_ATTEMPTS = 3
const REGISTRATION_ACK_TIMEOUT_MS = 10000
const POST_ACK_SETTLE_MS = 500
const PAIRING_CODE_TTL_MS = 70000
const RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000
const RATE_LIMIT_COOLDOWN_MAX_MS = 60 * 60 * 1000
const SUSPEND_CHECK_INTERVAL_MS = 15000
const SUSPEND_DRIFT_THRESHOLD_MS = 45000
const NETWORK_FLAP_WINDOW_MS = 5 * 60 * 1000
const NETWORK_FLAP_THRESHOLD = 5

const E164_MIN_LENGTH = 8
const E164_MAX_LENGTH = 15

/**
 * Calcula atraso de reconexão com backoff exponencial e jitter (±20%).
 *
 * @param {number} attempt Tentativa atual (0-indexed).
 * @param {number} [baseMs=3000] Atraso base em ms.
 * @param {number} [maxMs=60000] Teto em ms.
 * @param {number} [jitterRatio=0.2] Fração de jitter (0..0.5).
 * @param {() => number} [rng=Math.random] Gerador aleatório (injetável para testes).
 * @returns {number} Atraso em ms (inteiro >= 0).
 */
export function computeReconnectDelay(
  attempt,
  baseMs = 3000,
  maxMs = 60000,
  jitterRatio = 0.2,
  rng = Math.random
) {
  const safeAttempt = Math.max(0, Number(attempt) || 0)
  const exp = Math.min(baseMs * 2 ** safeAttempt, maxMs)
  const clampedJitter = Math.max(0, Math.min(0.5, jitterRatio))
  if (clampedJitter === 0) return Math.round(exp)
  const factor = 1 + (rng() * 2 - 1) * clampedJitter
  return Math.max(100, Math.round(exp * factor))
}

/**
 * Escala a espera quando o limite de tentativas (429) se repete:
 * 5min → 15min → 45min → 60min (teto).
 * @param {number} previousMs Espera anterior (0 = primeira ocorrência).
 * @returns {number} Próxima espera em ms.
 */
export function nextRateLimitCooldownMs(previousMs) {
  if (!previousMs) return RATE_LIMIT_COOLDOWN_MS
  return Math.min(previousMs * 3, RATE_LIMIT_COOLDOWN_MAX_MS)
}

/**
 * Normaliza um número de telefone para o formato internacional exigido pelo
 * pareamento (somente dígitos, DDI + número nacional).
 *
 * @param {string} raw Entrada bruta do usuário/configuração.
 * @returns {{digits: string|null, notes: string[]}}
 */
export function normalizePhoneNumber(raw) {
  const notes = []
  const text = String(raw ?? '')
  const hasExplicitDdi = text.includes('+')
  let digits = text.replace(/\D/g, '')
  if (!digits) return { digits: null, notes: ['número vazio'] }

  if (digits.startsWith('0')) {
    digits = digits.replace(/^0+/, '')
    notes.push('prefixo 0 inicial removido')
    if (!digits) return { digits: null, notes: ['número vazio'] }
  }

  if (
    !hasExplicitDdi &&
    !digits.startsWith('55') &&
    (digits.length === 10 || digits.length === 11)
  ) {
    const asBr = `55${digits}`
    const br = normalizeBrRules(asBr, [])
    if (br.digits) {
      notes.push('DDI 55 (Brasil) adicionado automaticamente')
      return { digits: br.digits, notes: [...notes, ...br.notes] }
    }
    notes.push('não é um número brasileiro válido — tratando como internacional')
  }

  if (digits.length < E164_MIN_LENGTH || digits.length > E164_MAX_LENGTH) {
    return {
      digits: null,
      notes: [
        `comprimento inválido (${digits.length} dígitos; E.164 aceita de ${E164_MIN_LENGTH} a ${E164_MAX_LENGTH}) — informe o DDI do país`,
      ],
    }
  }

  if (digits.startsWith('55')) {
    if (digits.length === 12 || digits.length === 13) {
      const br = normalizeBrRules(digits, [])
      return { digits: br.digits, notes: [...notes, ...br.notes] }
    }
    return {
      digits: null,
      notes: [
        ...notes,
        `DDI 55 (Brasil) com ${digits.length - 2} dígitos nacionais; o esperado são 10 (fixo) ou 11 (celular)`,
      ],
    }
  }

  notes.push('número fora do Brasil (DDI diferente de 55)')
  return { digits, notes }
}

function normalizeBrRules(digits, notes) {
  const local = digits.slice(2)
  const firstOfNumber = local[2]

  if (local.length === 11) {
    if (firstOfNumber !== '9') {
      return { digits: null, notes: ['celular com 11 dígitos deve começar com 9 após o DDD'] }
    }
  } else if (local.length === 10) {
    if (!/^[2-5]/.test(firstOfNumber ?? '')) {
      return { digits: null, notes: ['faltou o 9 do celular ou o DDD está errado'] }
    }
    notes.push('número fixo (8 dígitos) — o WhatsApp normalmente usa celular com 9')
  } else {
    return { digits: null, notes: ['quantidade de dígitos inesperada para o Brasil'] }
  }

  return { digits, notes }
}

export const normalizeBrPhoneNumber = normalizePhoneNumber

export function formatPhoneForDisplay(digits) {
  const isBr = digits.startsWith('55') && (digits.length === 12 || digits.length === 13)
  if (isBr) {
    const ddd = digits.slice(2, 4)
    const local = digits.slice(4)
    const tail =
      local.length === 9
        ? `${local.slice(0, 5)}-${local.slice(5)}`
        : `${local.slice(0, 4)}-${local.slice(4)}`
    return `+55 (${ddd}) ${tail}`
  }
  return `+${digits}`
}

const VERSION_SOURCES = [
  {
    name: 'WhiskeySockets (atualizada)',
    url: 'https://api.github.com/repos/WhiskeySockets/Baileys/contents/src/Defaults/baileys-version.json',
    extract: (data) => JSON.parse(Buffer.from(data.content, 'base64').toString('utf8')).version,
  },
  {
    name: 'atualização oficial do WhatsApp Web',
    url: 'https://web.whatsapp.com/check-update?version=2.3000.1000000000&platform=web',
    extract: (data) =>
      String(data?.currentVersion ?? '')
        .split('.')
        .map(Number),
  },
  {
    name: 'fork oficial',
    url: 'https://raw.githubusercontent.com/Itsukichann/Baileys/refs/heads/master/lib/Defaults/baileys-version.json',
    extract: (data) => data?.version,
  },
]

const quietLogger = {
  level: 'silent',
  child: () => quietLogger,
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
}

function isValidWaVersion(version) {
  return Array.isArray(version) && version.length === 3 && version.every((n) => Number.isFinite(n))
    ? version.map(Number)
    : null
}

/**
 * Inspeciona integridade básica dos arquivos da sessão sem modificar nada.
 * @param {string} sessionDir Diretório da sessão.
 * @returns {{ exists: boolean, credsPresent: boolean, valid: boolean, registered: boolean, corruptedReason: string|null }}
 */
export function inspectSessionIntegrity(sessionDir) {
  if (!fs.existsSync(sessionDir)) {
    return { exists: false, credsPresent: false, valid: true, registered: false, corruptedReason: null }
  }
  const credsPath = path.join(sessionDir, 'creds.json')
  if (!fs.existsSync(credsPath)) {
    const files = fs.readdirSync(sessionDir).filter((f) => !f.startsWith('.'))
    if (files.length > 0) {
      return {
        exists: true,
        credsPresent: false,
        valid: false,
        registered: false,
        corruptedReason: 'pasta de sessão contém chaves sem creds.json',
      }
    }
    return { exists: true, credsPresent: false, valid: true, registered: false, corruptedReason: null }
  }

  try {
    const raw = fs.readFileSync(credsPath, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') {
      return {
        exists: true,
        credsPresent: true,
        valid: false,
        registered: false,
        corruptedReason: 'creds.json não é um objeto JSON',
      }
    }
    return {
      exists: true,
      credsPresent: true,
      valid: true,
      registered: parsed.registered === true,
      corruptedReason: null,
    }
  } catch (error) {
    return {
      exists: true,
      credsPresent: true,
      valid: false,
      registered: false,
      corruptedReason: `creds.json ilegível (${error.message})`,
    }
  }
}

export class Connection {
  /**
   * @param {object} deps Dependências.
   * @param {import('../config/Config.js').Config} deps.config Configuração.
   * @param {object} [deps.baileysApi] Injeção opcional da API Baileys (testes).
   */
  constructor({ config, baileysApi = null }) {
    this.config = config
    this._baileysApi = baileysApi
    this.sock = null
    /** Estado legado ('connecting'|'open'|'close'|'pairing'). */
    this.state = 'connecting'
    /** Estado formal da máquina de estados V2. */
    this.machineState = ConnectionState.INITIALIZING
    this.closeReason = null
    this.attempts = 0
    this.totalReconnects = 0
    this.pairingAttempts = 0
    this.shouldReconnect = true
    this.waVersion = null
    this.waVersionSource = null
    this.auth = null
    this.pairingPhone = null
    this.pairingPhonePretty = null
    this.pairingInFlight = false
    this.codePublishedForSocket = null
    this.registrationAcked = false
    this.regAckWaiters = []
    this.rateLimitedUntil = 0
    this.rateLimitCooldownMs = 0
    this.connectedAt = null
    this.lastDisconnectAt = null
    this.lastLatencyMs = null

    /** Timers gerenciados explicitamente (evita vazamentos). */
    this.pairingExpiryTimer = null
    this.rateLimitTimer = null
    this.#reconnectTimer = null
    this.#reconnectResolve = null
    this.#openWatchdogTimer = null
    this.#suspendTimer = null

    /** Controle de socket/concorrência e limpeza de listeners. */
    this.#connectInFlight = null
    this.#socketCleanup = null
    this.#lastTickAt = Date.now()
    this.#disconnectTimestamps = []
    this.networkDiagnostics = {
      recentDisconnects: 0,
      unstable: false,
      lastReason: null,
      suspendRecoveries: 0,
    }
  }

  #reconnectTimer
  #reconnectResolve
  #openWatchdogTimer
  #suspendTimer
  #connectInFlight
  #socketCleanup
  #lastTickAt
  #disconnectTimestamps

  #api() {
    return this._baileysApi ?? api()
  }

  /** @returns {object|null} Socket conectado (ou em conexão). */
  getSocket() {
    return this.sock
  }

  /** JID do próprio número conectado (destino das recuperações). @returns {string|null} */
  getSelfJid() {
    const { jidNormalizedUser } = this.#api()
    const id = this.sock?.user?.id
    return id ? jidNormalizedUser(id) : null
  }

  /** Estado atual para o Dashboard e APIs. @returns {object} */
  getStatus() {
    return {
      state: this.state,
      machineState: this.machineState,
      closeReason: this.closeReason,
      attempts: this.attempts,
      totalReconnects: this.totalReconnects,
      connectedAt: this.connectedAt,
      lastLatencyMs: this.lastLatencyMs,
      network: { ...this.networkDiagnostics },
    }
  }

  /**
   * Etapa 1 do pareamento: verifica integridade da sessão e resolve o método
   * de pareamento ANTES de criar o socket.
   * Sessão corrompida nunca é apagada silenciosamente — exige ação explícita.
   * @returns {Promise<void>}
   */
  async preparePairing() {
    this.#transition(ConnectionState.INITIALIZING)
    const sessionDir = this.config.resolvePath(this.config.get('connection.sessionDir'))
    ensureDirSync(sessionDir, 0o700)
    await restrictPermissions(sessionDir, 0o700)

    const integrity = inspectSessionIntegrity(sessionDir)
    if (!integrity.valid) {
      this.#transition(ConnectionState.SESSION_INVALID)
      throw new Error(
        `sessão corrompida em "${sessionDir}": ${integrity.corruptedReason}. ` +
          'Execute o Session Doctor ou apague manualmente a pasta de sessão para parear novamente.'
      )
    }

    const { useMultiFileAuthState } = this.#api()
    this.auth = await useMultiFileAuthState(sessionDir)

    if (this.auth.state.creds.registered) {
      log.info(t('app.restoringSession'))
      return
    }

    if (this.auth.state.creds.me) {
      this.auth.state.creds.me = undefined
      await this.auth.saveCreds()
      log.info('pareamento anterior incompleto detectado — sessão reiniciada')
    }

    const authMode = this.config.get('connection.authMode') || 'pairing'
    if (authMode === 'qr') {
      log.info('modo QR Code selecionado para pareamento')
      return
    }

    let phone = String(this.config.get('connection.phoneNumber') || '')
      .replace(/\s+/g, ' ')
      .trim()
    let normalized = normalizePhoneNumber(phone)
    if (!normalized.digits) phone = await this.#promptPhoneNumber()
    normalized = normalizePhoneNumber(phone)
    if (!normalized.digits) {
      this.#transition(ConnectionState.AUTHENTICATION_REQUIRED)
      throw new Error(
        `número de telefone inválido (${normalized.notes.join('; ')}) — ` +
          'use DDI do país + número (ex.: 5519912345678, 19 91234-5678 ou +57 350 4660693)'
      )
    }
    if (normalized.notes.length) log.info(`número ajustado: ${normalized.notes.join('; ')}`)

    this.pairingPhone = normalized.digits
    this.pairingPhonePretty = formatPhoneForDisplay(normalized.digits)

    log.info(`número que será pareado: ${this.pairingPhonePretty}`)
    if (!(await this.#confirmPhoneNumber())) {
      this.#transition(ConnectionState.STOPPED)
      throw new Error('pareamento cancelado pelo usuário (número não confirmado)')
    }
  }

  /**
   * Etapa 2: inicializa a conexão (resolução de versão + socket + detector de suspensão).
   * @returns {Promise<void>}
   */
  async start() {
    this.shouldReconnect = true
    this.#startSuspendDetector()
    await this.#resolveWaVersion()
    await this.#connect()
  }

  async #resolveWaVersion() {
    const results = await Promise.allSettled(
      VERSION_SOURCES.map(async (source) => {
        const response = await fetch(source.url, { signal: AbortSignal.timeout(8000) })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const version = isValidWaVersion(source.extract(await response.json()))
        if (!version) throw new Error('formato inesperado')
        return { source: source.name, version }
      })
    )

    let best = null
    for (const result of results) {
      if (result.status !== 'fulfilled') continue
      if (!best || result.value.version[2] > best.version[2]) best = result.value
    }

    if (best) {
      this.waVersion = best.version.join('.')
      this.waVersionSource = best.source
      log.info(`versão do WhatsApp: ${this.waVersion} (${best.source})`)
      return
    }

    const bundled = isValidWaVersion(getBundledWaVersion())
    if (bundled) {
      this.waVersion = bundled.join('.')
      this.waVersionSource = 'embalada na biblioteca'
      log.warn(
        `sem acesso às versões atualizadas — usando a versão embutida (${this.waVersion}). ` +
          'Se a conexão for recusada pelo WhatsApp (405), verifique sua internet.'
      )
      return
    }
    this.waVersion = null
    this.waVersionSource = null
    log.warn('não foi possível determinar a versão do WhatsApp; usando padrão da biblioteca')
  }

  /** Cria um socket novo garantindo ausência de sockets duplicados. */
  async #connect() {
    if (!this.shouldReconnect) return
    if (this.#connectInFlight) return this.#connectInFlight

    this.#connectInFlight = this.#doConnect().finally(() => {
      this.#connectInFlight = null
    })
    return this.#connectInFlight
  }

  async #doConnect() {
    this.#clearReconnectTimer()
    this.#clearOpenWatchdog()
    this.#clearPairingExpiry()
    this.#detachSocket()

    const { default: makeWASocket } = this.#api()
    this.#transition(ConnectionState.CONNECTING)
    this.registrationAcked = false

    if (this.auth?.state?.creds && !this.auth.state.creds.registered && this.auth.state.creds.me) {
      this.auth.state.creds.me = undefined
    }

    const connectStartedAt = Date.now()
    const authMode = this.config.get('connection.authMode') || 'pairing'

    this.sock = makeWASocket({
      auth: this.auth.state,
      logger: quietLogger,
      printQRInTerminal: authMode === 'qr',
      browser: this.#canonicalBrowser(),
      markOnlineOnConnect: this.config.get('connection.markOnlineOnConnect'),
      syncFullHistory: this.config.get('connection.syncFullHistory'),
      version: this.waVersion ? this.waVersion.split('.').map(Number) : undefined,
    })

    this.#registerSocketEvents(connectStartedAt)
    bus.emit(EVENTS.CONNECTION_SOCKET, { sock: this.sock })
    this.#armOpenWatchdog()

    if (!this.auth?.state?.creds?.registered && this.pairingPhone && authMode !== 'qr') {
      if (Date.now() < this.rateLimitedUntil) {
        log.info('aguardando fim do limite de tentativas antes de pedir novo código')
      } else {
        void this.#attemptPairing()
      }
    }
  }

  /** Remove listeners e encerra o socket anterior para evitar sockets duplicados. */
  #detachSocket() {
    if (this.#socketCleanup) {
      try {
        this.#socketCleanup()
      } catch {
        /* ignore */
      }
      this.#socketCleanup = null
    }
    if (this.sock) {
      try {
        this.sock.end?.(new Error('socket-replaced'))
      } catch {
        /* já encerrado */
      }
      this.sock = null
    }
  }

  #armOpenWatchdog() {
    this.#clearOpenWatchdog()
    const sock = this.sock
    this.#openWatchdogTimer = setTimeout(() => {
      this.#openWatchdogTimer = null
      if (this.sock !== sock) return
      if (this.machineState === ConnectionState.CONNECTED || this.auth?.state?.creds?.registered) {
        return
      }
      const rawState = sock?.ws?.socket?.readyState ?? sock?.ws?.readyState
      if (sock?.ws?.isOpen || rawState === 1) return
      log.warn('a conexão não abriu em 30s — encerrando para tentar novamente')
      try {
        sock?.end(new Error('connect-timeout'))
      } catch {
        /* socket já encerrado */
      }
    }, 30000)
    this.#openWatchdogTimer.unref()
  }

  #clearOpenWatchdog() {
    if (this.#openWatchdogTimer) {
      clearTimeout(this.#openWatchdogTimer)
      this.#openWatchdogTimer = null
    }
  }

  #generatePairingCode() {
    const custom = String(this.config.get('connection.customPairingCode') || '')
      .replace(/[^a-zA-Z0-9]/g, '')
      .toUpperCase()
    if (custom.length === 8) return custom
    const { bytesToCrockford } = this.#api()
    return bytesToCrockford(randomBytes(5)).toUpperCase()
  }

  async #attemptPairing() {
    if (this.pairingInFlight) return
    if (this.codePublishedForSocket === this.sock) return
    this.pairingInFlight = true
    try {
      this.#transition(ConnectionState.PAIRING)
      log.info(t('app.generatingPairing'))

      await this.#waitForWebsocket()
      const acked = await this.#waitForRegistrationAck(REGISTRATION_ACK_TIMEOUT_MS)
      if (this.auth?.state?.creds?.registered) return
      if (this.codePublishedForSocket === this.sock) return
      if (!acked) {
        log.warn('o servidor não confirmou o registro em 10s — pedindo o código mesmo assim')
      } else {
        await sleep(POST_ACK_SETTLE_MS)
      }

      if (this.pairingAttempts >= MAX_PAIRING_ATTEMPTS) {
        log.error(
          'número máximo de tentativas de pareamento atingido. ' +
            'Verifique data/hora do aparelho e a conexão; depois execute novamente.'
        )
        this.shouldReconnect = false
        this.#transition(ConnectionState.AUTHENTICATION_REQUIRED)
        return
      }
      this.pairingAttempts += 1

      const code = await this.sock.requestPairingCode(
        this.pairingPhone,
        this.#generatePairingCode()
      )
      this.codePublishedForSocket = this.sock
      const pretty = `${code.slice(0, 4)}-${code.slice(4)}`
      log.info(`${t('app.pairingCodeTitle')}: ${pretty}`)
      log.info(`confira o número no celular: ${this.pairingPhonePretty}`)
      log.info(t('app.pairingHelp'))
      log.info(t('app.waitingAuth'))
      this.#transition(ConnectionState.PAIRING)
      bus.emit(EVENTS.CONNECTION_PAIRING, { code: pretty, phone: this.pairingPhonePretty })
      this.#armPairingExpiry()
    } catch (error) {
      log.warn(
        `pedido de pareamento falhou (${error?.message ?? 'socket indisponível'}); ` +
          'nova tentativa na próxima conexão'
      )
    } finally {
      this.pairingInFlight = false
    }
  }

  #armPairingExpiry() {
    this.#clearPairingExpiry()
    const sock = this.sock
    this.pairingExpiryTimer = setTimeout(() => {
      this.pairingExpiryTimer = null
      if (this.sock !== sock) return
      if (this.machineState === ConnectionState.CONNECTED || this.auth?.state?.creds?.registered) {
        return
      }
      log.warn('o código expirou sem confirmação — gerando nova sessão e novo código')
      this.pairingAttempts = 0
      try {
        sock?.end(new Error('pairing-code-expired'))
      } catch {
        /* socket já encerrado */
      }
    }, PAIRING_CODE_TTL_MS)
    this.pairingExpiryTimer.unref()
  }

  #clearPairingExpiry() {
    if (this.pairingExpiryTimer) {
      clearTimeout(this.pairingExpiryTimer)
      this.pairingExpiryTimer = null
    }
  }

  #canonicalBrowser() {
    const CANONICAL_OS = ['Mac OS', 'Windows']
    const KNOWN_BROWSERS = ['Chrome', 'Firefox', 'IE', 'Opera', 'Safari', 'Edge']
    const configured = this.config.get('connection.browser')
    const triple =
      Array.isArray(configured) && configured.length === 3
        ? configured.map(String)
        : ['Mac OS', 'Chrome', '120.0.0']

    const os = CANONICAL_OS.includes(triple[0]) ? triple[0] : 'Mac OS'
    const browserName = KNOWN_BROWSERS.includes(triple[1]) ? triple[1] : 'Chrome'
    const canonical = [os, browserName, triple[2]]
    if (os !== triple[0] || browserName !== triple[1]) {
      log.info(`identidade de pareamento ajustada para "${browserName} (${os})"`)
    }
    return canonical
  }

  /** Registra os eventos do socket atual com limpeza garantida. */
  #registerSocketEvents(connectStartedAt) {
    const sock = this.sock

    const onCredsUpdate = async () => {
      try {
        await this.auth.saveCreds()
      } catch (error) {
        log.error(`falha ao salvar credenciais: ${error.message}`)
      }
    }
    const onServerIq = (stanza) => this.#onServerIq(stanza)
    const onConnectionUpdate = (update) => {
      if (this.sock !== sock) return // ignora socket antigo
      void this.#onConnectionUpdate(update, connectStartedAt)
    }

    sock.ev.on('creds.update', onCredsUpdate)
    sock.ws?.on?.('CB:iq', onServerIq)
    sock.ev.on('connection.update', onConnectionUpdate)

    this.#socketCleanup = () => {
      sock.ev.off?.('creds.update', onCredsUpdate)
      sock.ws?.off?.('CB:iq', onServerIq)
      sock.ev.off?.('connection.update', onConnectionUpdate)
    }
  }

  #onServerIq(stanza) {
    try {
      if (this.auth?.state?.creds?.registered) return
      const attrs = stanza?.attrs ?? {}
      const children = Array.isArray(stanza?.content) ? stanza.content : []
      const childSummary =
        children
          .map((c) => {
            const a = Object.entries(c?.attrs ?? {})
              .map(([k, v]) => `${k}=${v}`)
              .join(' ')
            return a ? `${c?.tag}(${a})` : c?.tag
          })
          .join(', ') || 'vazio'

      const errorChild = children.find((c) => c?.tag === 'error')
      if (attrs.type === 'error' || errorChild) {
        log.warn(`servidor RECUSOU pareamento: ${childSummary}`)
        if (String(errorChild?.attrs?.code) === '429') this.#enterRateLimitCooldown()
        return
      }
      if (children.some((c) => c?.tag === 'pair-device')) {
        log.info('registro aceito pelo servidor')
        this.#resolveRegistrationAck()
        return
      }
      if (children.some((c) => c?.tag === 'link_code_companion_reg')) {
        log.info(`servidor respondeu ao pareamento: ${childSummary}`)
        this.#resolveRegistrationAck()
        return
      }
      if (children.some((c) => c?.tag === 'pair-success')) {
        log.info('pareamento confirmado pelo servidor')
        return
      }
      if (attrs.type === 'result') {
        log.info(`servidor confirmou iq (${childSummary})`)
      }
    } catch {
      /* diagnóstico nunca pode quebrar o pareamento */
    }
  }

  #resolveRegistrationAck() {
    if (this.registrationAcked) return
    this.registrationAcked = true
    for (const resolve of this.regAckWaiters.splice(0)) resolve()
  }

  #enterRateLimitCooldown() {
    if (this.rateLimitTimer) return
    this.#clearPairingExpiry()
    this.pairingAttempts = 0
    this.rateLimitCooldownMs = nextRateLimitCooldownMs(this.rateLimitCooldownMs)
    this.rateLimitedUntil = Date.now() + this.rateLimitCooldownMs
    const minutes = Math.round(this.rateLimitCooldownMs / 60000)
    log.warn(
      `o WhatsApp LIMITOU as tentativas de pareamento deste número (erro 429). ` +
        `Nenhuma nova tentativa será feita por ${minutes} min.`
    )
    log.warn(
      'não tente novamente nesse período — insistir aumenta o bloqueio. ' +
        'O Viewer tenta de novo sozinho ao fim da espera.'
    )
    bus.emit(EVENTS.CONNECTION_PAIRING, { code: null, phone: null })
    this.rateLimitTimer = setTimeout(() => {
      this.rateLimitTimer = null
      void this.#retryPairingAfterCooldown()
    }, this.rateLimitCooldownMs)
    this.rateLimitTimer.unref()
  }

  async #retryPairingAfterCooldown() {
    if (this.auth?.state?.creds?.registered || this.machineState === ConnectionState.CONNECTED) {
      return
    }
    this.rateLimitedUntil = 0
    log.info('fim da espera do limite de tentativas — pedindo novo código')
    this.codePublishedForSocket = null
    void this.#attemptPairing()
  }

  #clearRateLimitTimer() {
    if (this.rateLimitTimer) {
      clearTimeout(this.rateLimitTimer)
      this.rateLimitTimer = null
    }
  }

  #waitForRegistrationAck(timeoutMs) {
    if (this.registrationAcked) return Promise.resolve(true)
    return new Promise((resolve) => {
      const wrapped = () => {
        clearTimeout(timer)
        resolve(this.registrationAcked)
      }
      const timer = setTimeout(() => {
        this.regAckWaiters = this.regAckWaiters.filter((w) => w !== wrapped)
        resolve(false)
      }, timeoutMs)
      timer.unref()
      this.regAckWaiters.push(wrapped)
    })
  }

  /**
   * Trata atualizações de conexão (público internamente e testável via `handleConnectionUpdate`).
   * @param {{connection?: string, lastDisconnect?: object, qr?: string}} update
   * @param {number} [connectStartedAt]
   */
  async handleConnectionUpdate(update, connectStartedAt = Date.now()) {
    return this.#onConnectionUpdate(update, connectStartedAt)
  }

  async #onConnectionUpdate(update, connectStartedAt = Date.now()) {
    const { connection, lastDisconnect, qr } = update

    if (qr) {
      this.#transition(ConnectionState.PAIRING)
      bus.emit(EVENTS.CONNECTION_QR, { qr })
      log.info('QR Code de pareamento emitido')
    }

    if (connection === 'open') {
      this.attempts = 0
      this.pairingAttempts = 0
      this.rateLimitCooldownMs = 0
      this.connectedAt = Date.now()
      this.lastLatencyMs = Math.max(1, this.connectedAt - connectStartedAt)
      this.#clearPairingExpiry()
      this.#clearOpenWatchdog()
      this.#transition(ConnectionState.CONNECTED)
      log.info(t('app.connected'))
      return
    }

    if (connection === 'connecting') {
      if (this.machineState !== ConnectionState.PAIRING) {
        this.#transition(ConnectionState.CONNECTING)
      }
      return
    }

    if (connection !== 'close') return
    this.#clearPairingExpiry()
    this.#clearOpenWatchdog()
    this.lastDisconnectAt = Date.now()

    const { DisconnectReason } = this.#api()
    const statusCode = lastDisconnect?.error?.output?.statusCode ?? lastDisconnect?.error?.statusCode
    this.#recordDisconnect(statusCode ?? lastDisconnect?.error?.message ?? 'desconhecido')

    switch (statusCode) {
      case DisconnectReason.loggedOut:
        log.error(t('app.loggedOut'))
        this.shouldReconnect = false
        this.#transition(ConnectionState.AUTHENTICATION_REQUIRED, statusCode)
        bus.emit(EVENTS.STOPPING, { reason: 'logged-out' })
        return

      case DisconnectReason.badSession:
        log.error(
          'sessão inválida/corrompida — novo pareamento autorizado é necessário (nenhuma sessão foi removida silenciosamente)'
        )
        this.shouldReconnect = false
        this.#transition(ConnectionState.SESSION_INVALID, statusCode)
        return

      case DisconnectReason.multideviceMismatch:
        log.warn('incompatibilidade multidevice — reparar a sessão pode ser necessário')
        this.#transition(ConnectionState.DISCONNECTED, statusCode)
        break

      case DisconnectReason.connectionReplaced:
        log.error('conexão substituída por outra instância usando a mesma sessão (440)')
        this.shouldReconnect = false
        this.#transition(ConnectionState.ERROR, statusCode)
        return

      case DisconnectReason.restartRequired:
        log.info('reinicialização do socket solicitada pelo servidor')
        this.#transition(ConnectionState.DISCONNECTED, statusCode)
        break

      case 405:
        if (!this.auth?.state?.creds?.registered) {
          log.warn('conexão recusada pelo WhatsApp durante o pareamento — nova tentativa agendada')
        } else {
          log.warn('conexão recusada pelo WhatsApp (405)')
        }
        this.#transition(ConnectionState.DISCONNECTED, statusCode)
        break

      default: {
        const detail = statusCode ?? lastDisconnect?.error?.message ?? 'desconhecido'
        log.info(`${t('app.disconnected')} (${detail})`)
        this.#transition(ConnectionState.DISCONNECTED, statusCode)
      }
    }

    await this.#scheduleReconnect()
  }

  /** Registra desconexão e diagnostica instabilidade (flap de rede). */
  #recordDisconnect(reason) {
    const now = Date.now()
    this.#disconnectTimestamps.push(now)
    this.#disconnectTimestamps = this.#disconnectTimestamps.filter(
      (ts) => now - ts <= NETWORK_FLAP_WINDOW_MS
    )
    const unstable = this.#disconnectTimestamps.length >= NETWORK_FLAP_THRESHOLD
    this.networkDiagnostics = {
      ...this.networkDiagnostics,
      recentDisconnects: this.#disconnectTimestamps.length,
      unstable,
      lastReason: String(reason),
    }
    if (unstable) {
      log.warn(
        `instabilidade de rede detectada (${this.#disconnectTimestamps.length} quedas nos últimos 5 min)`
      )
      bus.emit(EVENTS.CONNECTION_NETWORK_DIAG, { ...this.networkDiagnostics })
    }
  }

  /** Reconecta com backoff exponencial + jitter e timer cancelável. */
  async #scheduleReconnect() {
    const enabled = this.config.get('connection.reconnect.enabled')
    const maxAttempts = this.config.get('connection.reconnect.maxAttempts')
    if (!enabled || !this.shouldReconnect) return
    if (maxAttempts > 0 && this.attempts >= maxAttempts) {
      log.error('limite de tentativas de reconexão atingido')
      this.shouldReconnect = false
      this.#transition(ConnectionState.ERROR)
      return
    }

    const base = this.config.get('connection.reconnect.baseDelayMs')
    const max = this.config.get('connection.reconnect.maxDelayMs')
    const delay = computeReconnectDelay(this.attempts, base, max, 0.2)
    this.attempts += 1
    this.totalReconnects += 1
    this.#transition(ConnectionState.RECONNECTING)
    log.info(
      `${t('app.reconnecting')} (tentativa ${this.attempts} em ${Math.round(delay / 1000)}s)`
    )

    this.#clearReconnectTimer()
    await new Promise((resolve) => {
      this.#reconnectResolve = resolve
      this.#reconnectTimer = setTimeout(() => {
        this.#reconnectTimer = null
        this.#reconnectResolve = null
        resolve()
      }, delay)
    })

    if (!this.shouldReconnect) return

    try {
      await this.#connect()
    } catch (error) {
      log.error(`falha ao reconectar: ${error.message}`)
      await this.#scheduleReconnect()
    }
  }

  #clearReconnectTimer() {
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }
    if (this.#reconnectResolve) {
      const resolve = this.#reconnectResolve
      this.#reconnectResolve = null
      resolve()
    }
  }

  /** Detecta suspensão/hibernação do dispositivo (ex.: Doze no Android/Termux). */
  #startSuspendDetector() {
    this.#stopSuspendDetector()
    this.#lastTickAt = Date.now()
    this.#suspendTimer = setInterval(() => {
      const now = Date.now()
      const drift = now - this.#lastTickAt - SUSPEND_CHECK_INTERVAL_MS
      this.#lastTickAt = now
      if (drift > SUSPEND_DRIFT_THRESHOLD_MS) {
        this.networkDiagnostics.suspendRecoveries += 1
        log.warn(
          `suspensão do dispositivo detectada (${Math.round(drift / 1000)}s em pausa) — verificando socket`
        )
        const ws = this.sock?.ws
        const rawState = ws?.socket?.readyState ?? ws?.readyState
        if (this.shouldReconnect && (!this.sock || (!ws?.isOpen && rawState !== 1))) {
          void this.#connect()
        }
      }
    }, SUSPEND_CHECK_INTERVAL_MS)
    this.#suspendTimer.unref()
  }

  #stopSuspendDetector() {
    if (this.#suspendTimer) {
      clearInterval(this.#suspendTimer)
      this.#suspendTimer = null
    }
  }

  async #waitForWebsocket(timeoutMs = 30000) {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      if (!this.shouldReconnect) throw new Error('conexão interrompida')
      if (this.auth?.state?.creds?.registered) return
      const ws = this.sock?.ws
      const rawState = ws?.socket?.readyState ?? ws?.readyState
      if (ws?.isOpen || rawState === 1) return
      if (ws?.isClosed || rawState === 3) {
        await sleep(400)
        continue
      }
      await sleep(150)
    }
    throw new Error('websocket não abriu a tempo para o pareamento')
  }

  async #promptPhoneNumber() {
    if (!process.stdin.isTTY) {
      throw new Error(
        'defina connection.phoneNumber no viewer.config.json para parear sem terminal interativo'
      )
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    try {
      return await new Promise((resolve) => {
        rl.question(`\n${t('app.pairingPrompt')} `, resolve)
      })
    } finally {
      rl.close()
    }
  }

  async #confirmPhoneNumber() {
    if (!process.stdin.isTTY) {
      log.warn('terminal não interativo — seguindo com o número informado')
      return true
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    try {
      const answer = await new Promise((resolve) => {
        rl.question(`${t('app.pairingConfirm')} ${this.pairingPhonePretty}? [s/N] `, resolve)
      })
      return /^s(sim)?$/i.test(answer.trim())
    } finally {
      rl.close()
    }
  }

  /**
   * Realiza transição validada na máquina de estados e publica evento compatível.
   * @param {string} nextState Novo estado da máquina (`ConnectionState`).
   * @param {number|null} [statusCode] Código de desconexão.
   */
  #transition(nextState, statusCode = null) {
    const allowed = ALLOWED_TRANSITIONS[this.machineState]
    if (allowed && !allowed.has(nextState) && this.machineState !== nextState) {
      log.debug(`transição fora da tabela: ${this.machineState} -> ${nextState}`)
    }
    this.machineState = nextState
    this.state = LEGACY_STATE_MAP[nextState] ?? 'close'
    this.closeReason = statusCode
    bus.emit(EVENTS.CONNECTION_STATE, {
      state: this.state,
      machineState: this.machineState,
      statusCode,
    })
  }

  /** Encerra a conexão e todos os timers/listeners (shutdown gracioso). */
  async close() {
    this.shouldReconnect = false
    this.#clearPairingExpiry()
    this.#clearRateLimitTimer()
    this.#clearReconnectTimer()
    this.#clearOpenWatchdog()
    this.#stopSuspendDetector()
    for (const resolve of this.regAckWaiters.splice(0)) resolve()
    this.#detachSocket()
    this.#transition(ConnectionState.STOPPED)
  }
}
