/**
 * @file src/terminal/Dashboard.js
 * @module terminal/dashboard
 *
 * DASHBOARD TERMINAL V3
 *
 * - Identidade visual minimalista, tecnológica e profissional (Void Purple padrão).
 * - 6 temas nativos + fallback para terminais sem cor ou sem Unicode.
 * - Atualização diferencial por linha (sem cintilação / baixo consumo de CPU no Termux).
 * - Layout responsivo adaptado a largura e altura do terminal.
 * - Exibe: versão, canal, Node/Baileys/WhatsApp, conexão, uptime, CPU, RAM, disco,
 *   tarefas processadas, sucessos, erros, fila, taxa de sucesso, reconexões, latência,
 *   estado dos módulos/banco/plugins e logs recentes.
 */

import os from 'node:os'
import path from 'node:path'
import { bus } from '../core/EventBus.js'
import {
  EVENTS,
  APP_NAME,
  APP_VERSION,
  NODE_VERSION,
  RELEASE_CHANNELS,
  ROOT_DIR,
} from '../constants.js'
import { readSupervisorStatus } from '../supervisor/Diagnostics.js'
import { readHeartbeatFile, evaluateHealth } from '../supervisor/Heartbeat.js'
import { isTermuxEnvironment, resolveTermuxPaths } from '../supervisor/TermuxService.js'
import fs from 'node:fs'
import { getBaileysVersion } from '../lib/baileys.js'
import {
  box,
  center,
  progressBar,
  formatBytes,
  truncate,
  ansi,
  supportsUnicode,
} from '../utils/text.js'
import { formatUptime, formatClock } from '../utils/time.js'
import { sampleProcessCpu, processMemory, platformLabel } from '../utils/system.js'
import { diskSpace } from '../utils/fs.js'
import { getTheme } from './theme.js'
import { LOGO } from './logo.js'
import { setConsoleSink, getRecentEntries } from '../logger/index.js'
import { t } from '../i18n/index.js'

const DEFAULT_WIDTH = 66
const MIN_LOG_LINES = 3
const SPINNER_UNICODE = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const SPINNER_ASCII = ['|', '/', '-', '\\']

export class Dashboard {
  /**
   * @param {object} deps Dependências.
   * @param {import('../config/Config.js').Config} deps.config Configuração.
   * @param {import('../connection/Connection.js').Connection} deps.connection Conexão.
   * @param {import('../stats/Stats.js').Stats} deps.stats Estatísticas.
   * @param {import('../cache/MessageCache.js').MessageCache} deps.cache Cache.
   * @param {import('../core/Lifecycle.js').LifecycleManager} [deps.lifecycle] Ciclo de vida.
   * @param {import('../database/Database.js').Database} [deps.db] Banco de dados.
   * @param {import('../plugins/PluginLoader.js').PluginLoader} [deps.plugins] Plugins.
   * @param {import('../viewer/pipeline.js').RecoveryPipeline} [deps.pipeline] Pipeline.
   */
  constructor({ config, connection, stats, cache, lifecycle = null, db = null, plugins = null, pipeline = null }) {
    this.config = config
    this.connection = connection
    this.stats = stats
    this.cache = cache
    this.lifecycle = lifecycle
    this.db = db
    this.plugins = plugins
    this.pipeline = pipeline
    this.theme = getTheme(config.get('viewer.theme'))
    this.timer = null
    this.diskTimer = null
    this.running = false
    this.prevFrameLines = []
    this.resizeHandler = null
    this.pairingCode = null
    this.pairingPhone = null
    this.logBuffer = []
    this.maxLogLines = config.get('dashboard.logLines') || 8
    this.diskInfo = null
    this.tick = 0
    this.handlers = []
  }

  #canRender() {
    return Boolean(this.config.get('dashboard.enabled')) && Boolean(process.stdout.isTTY)
  }

  setTheme(name) {
    this.theme = getTheme(name)
    this.prevFrameLines = []
    if (this.running) this.render()
  }

  start() {
    if (this.running || !this.#canRender()) return
    this.handlers.push([
      EVENTS.LOG_ENTRY,
      bus.safeOn(EVENTS.LOG_ENTRY, (entry) => {
        if (!this.running) return
        this.pushLog(entry)
      }),
    ])

    this.handlers.push([
      EVENTS.CONNECTION_PAIRING,
      bus.safeOn(EVENTS.CONNECTION_PAIRING, ({ code, phone }) => {
        this.pairingCode = code
        if (phone) this.pairingPhone = phone
        if (this.running) this.render()
      }),
    ])

    this.handlers.push([
      EVENTS.CONNECTION_STATE,
      bus.safeOn(EVENTS.CONNECTION_STATE, ({ state }) => {
        if (state === 'open') {
          this.pairingCode = null
          this.pairingPhone = null
        }
        if (this.running) this.render()
      }),
    ])

    this.handlers.push([
      EVENTS.THEME_CHANGED,
      bus.safeOn(EVENTS.THEME_CHANGED, ({ theme }) => {
        this.setTheme(theme)
      }),
    ])

    for (const entry of getRecentEntries(this.maxLogLines)) this.pushLog(entry)

    this.running = true
    this.prevFrameLines = []
    setConsoleSink(false)
    process.stdout.write(ansi.altScreenOn + ansi.clearScreen + ansi.hideCursor)

    this.resizeHandler = () => {
      this.prevFrameLines = []
      if (this.running) this.render()
    }
    process.stdout.on('resize', this.resizeHandler)

    this.#refreshDisk()
    this.diskTimer = setInterval(() => this.#refreshDisk(), 15000)
    this.diskTimer.unref()

    this.render()
    this.timer = setInterval(() => {
      this.tick += 1
      this.render()
    }, this.config.get('dashboard.refreshMs') || 2000)
    this.timer.unref()
  }

  #refreshDisk() {
    void diskSpace(ROOT_DIR)
      .then((res) => {
        this.diskInfo = res
      })
      .catch(() => {})
  }

  pushLog(entry) {
    this.logBuffer.push(entry)
    if (this.logBuffer.length > this.maxLogLines) this.logBuffer.shift()
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    if (this.diskTimer) clearInterval(this.diskTimer)
    this.diskTimer = null
    if (this.resizeHandler) process.stdout.off('resize', this.resizeHandler)
    this.resizeHandler = null
    for (const [ev, fn] of this.handlers) bus.safeOff(ev, fn)
    this.handlers = []
    if (this.running) {
      process.stdout.write(ansi.showCursor + ansi.altScreenOff)
      this.running = false
      this.prevFrameLines = []
      setConsoleSink(true)
    }
  }

  #statusLabel() {
    const status = this.connection.getStatus()
    const state = status.state
    const machine = status.machineState
    const th = this.theme
    const unicode = supportsUnicode()
    const spinnerFrames = unicode ? SPINNER_UNICODE : SPINNER_ASCII
    const spin = spinnerFrames[this.tick % spinnerFrames.length]
    const dotOk = unicode ? '●' : '*'
    const dotWarn = unicode ? spin : '*'
    const dotErr = unicode ? '○' : '!'

    switch (state) {
      case 'open':
        return th.ok(`${dotOk} ${t('status.open')} (${machine ?? 'CONNECTED'})`)
      case 'pairing':
        return th.warn(`${dotWarn} ${t('status.waitingPairing')} (${machine ?? 'PAIRING'})`)
      case 'connecting':
        return th.warn(`${dotWarn} ${t('status.connecting')} (${machine ?? 'CONNECTING'})`)
      default:
        return th.error(`${dotErr} ${t('status.close')} (${machine ?? 'DISCONNECTED'})`)
    }
  }

  #row(label, value) {
    return `${this.theme.label(label.padEnd(20))} ${value}`
  }

  /** Monta o quadro adaptado à largura e altura do terminal. */
  buildFrame(rows = 44, columns = 80) {
    const th = this.theme
    const width = Math.max(48, Math.min(DEFAULT_WIDTH, columns - 2))
    const ascii = !supportsUnicode()
    const boxOpts = { titlePaint: th.title, borderPaint: th.frame, ascii }

    const snap = this.stats.snapshot()
    const connStatus = this.connection.getStatus()
    const uptimeMs = Date.now() - snap.startedAt.getTime()
    const channel = RELEASE_CHANNELS[this.config.get('update.channel')]?.label ?? 'Stable'

    const headerFull = [
      ...LOGO.map((row) => '  ' + th.brand(row)),
      center(th.title(`${APP_NAME} V2 — ${t('app.tagline')}`), width),
      center(th.muted(`v${APP_VERSION} • ${t('dashboard.channel')}: ${channel} • ${th.displayName}`), width),
      '',
    ]
    const headerCompact = [
      center(th.title(`${APP_NAME} V2 — ${t('app.tagline')}`), width),
      center(th.muted(`v${APP_VERSION} • ${t('dashboard.channel')}: ${channel} • ${th.displayName}`), width),
      '',
    ]

    const latencyText =
      connStatus.lastLatencyMs != null
        ? `${connStatus.lastLatencyMs}ms`
        : snap.avgRecoveryMs > 0
          ? `${snap.avgRecoveryMs}ms`
          : '—'

    const connectionLines = [
      this.#row(t('dashboard.status'), this.#statusLabel()),
      this.#row(t('dashboard.uptime'), th.value(formatUptime(uptimeMs))),
      this.#row(t('dashboard.startedAt'), th.value(formatClock(snap.startedAt))),
      this.#row(
        'Reconexões/Latência',
        th.value(`${connStatus.totalReconnects ?? 0} • ${latencyText}`)
      ),
    ]

    if (this.pairingCode) {
      if (this.pairingPhone) {
        connectionLines.push(this.#row(t('dashboard.pairingPhone'), th.value(this.pairingPhone)))
      }
      connectionLines.push(this.#row(t('dashboard.pairingCode'), th.title(this.pairingCode)))
      connectionLines.push(
        this.#row(t('dashboard.pairingWhere'), th.warn('Aparelhos conectados -> nº de telefone'))
      )
    }
    const connBox = box(t('dashboard.connection'), connectionLines, width, boxOpts)

    const waVersion = this.connection.waVersion
      ? th.value(this.connection.waVersion)
      : th.muted('indisponível')

    const modCount = this.lifecycle ? Object.keys(this.lifecycle.getStatuses()).length : 0
    const dbStatus = this.db ? (this.db.dirty ? 'pendente' : 'sincronizado') : 'ativo'
    const pluginSummary = this.plugins?.getSummary
      ? this.plugins.getSummary()
      : { active: this.plugins?.loaded?.length ?? 0, failed: 0 }

    const sysBox = box(
      t('dashboard.system'),
      [
        this.#row(t('dashboard.node'), th.value(`v${NODE_VERSION} | Baileys ${getBaileysVersion()}`)),
        this.#row(t('dashboard.whatsapp'), th.value(`${waVersion} (${platformLabel()})`)),
        this.#row(
          'Módulos / DB / Plug',
          th.value(
            `${modCount || 'core'} • ${dbStatus} • ${pluginSummary.active} ok` +
              (pluginSummary.failed ? `/${pluginSummary.failed} err` : '')
          )
        ),
      ],
      width,
      boxOpts
    )

    const cpu = sampleProcessCpu()
    const ram = processMemory()
    const ramRatio = Math.min(1, ram / os.totalmem())
    const diskText = this.diskInfo
      ? `${formatBytes(this.diskInfo.free)} livres`
      : 'calculando...'
    const resBox = box(
      t('dashboard.resources'),
      [
        this.#row(
          t('dashboard.cpu'),
          `${th.bar.filled(progressBar(cpu / 100, 16, { ascii }))} ${th.value(cpu.toFixed(1).padStart(5))}%`
        ),
        this.#row(
          t('dashboard.ram'),
          `${th.bar.filled(progressBar(ramRatio, 16, { ascii }))} ${th.value(formatBytes(ram).padStart(7))}`
        ),
        this.#row('Disco', th.value(diskText)),
      ],
      width,
      boxOpts
    )

    const qMetrics = this.pipeline?.queue?.getMetrics?.() ?? { pending: 0, active: 0 }
    const storage = this.pipeline?.getStorageMetrics?.() ?? {
      activeDownloads: 0,
      completedDownloads: snap.session.mediaRecovered,
      failedDownloads: snap.session.errors,
      lastError: null,
      lastSavedFile: null,
      saveDir: this.config.get('media.saveDir') || 'media/saved',
      storageState: 'OK',
      freeBytes: this.diskInfo?.free ?? null,
    }
    const totalOps = snap.session.mediaRecovered + snap.session.errors
    const successRate =
      totalOps > 0 ? Math.round((snap.session.mediaRecovered / totalOps) * 100) : 100
    const freeSpaceText =
      storage.freeBytes != null
        ? formatBytes(storage.freeBytes)
        : this.diskInfo
          ? formatBytes(this.diskInfo.free)
          : '—'
    const lastSavedText = storage.lastSavedFile
      ? `${truncate(storage.lastSavedFile.name, 18)} (${formatBytes(storage.lastSavedFile.sizeBytes)})`
      : 'nenhum'
    const lastErrText = storage.lastError ? truncate(storage.lastError, 28) : 'nenhum'

    const actBox = box(
      t('dashboard.activity'),
      [
        this.#row('Tarefas / Fila', th.value(`${snap.session.messagesProcessed} • fila ${qMetrics.pending}+${qMetrics.active}`)),
        this.#row(
          'Downloads Atv/Ok/Err',
          `${th.value(String(storage.activeDownloads))} atv • ${th.ok(String(storage.completedDownloads))} ok • ${
            storage.failedDownloads ? th.error(String(storage.failedDownloads)) : th.value('0')
          } err (${successRate}%)`
        ),
        this.#row(
          'Armazenamento',
          `${storage.storageState === 'OK' ? th.ok('OK') : th.error(storage.storageState)} • ${th.value(freeSpaceText)} livres`
        ),
        this.#row('Pasta de Destino', th.value(truncate(storage.saveDir, width - 27))),
        this.#row('Último Salvamento', th.value(lastSavedText)),
        this.#row('Último Erro', storage.lastError ? th.error(lastErrText) : th.muted('nenhum')),
        this.#row(t('dashboard.cache'), th.value(`${this.cache.size} view once`)),
      ],
      width,
      boxOpts
    )

    const footer = center(th.muted('Ctrl+C para encerrar • Tema: ' + th.displayName), width)

    const runtimeDir = path.resolve(
      ROOT_DIR,
      this.config.get('supervisor.runtimeDir') || 'data/runtime'
    )
    const supStatus = readSupervisorStatus(path.join(runtimeDir, 'supervisor-status.json'))
    const hb = readHeartbeatFile(path.join(runtimeDir, 'heartbeat.json'))
    const healthEval = hb
      ? evaluateHealth(hb, {
          heartbeatTimeoutMs: this.config.get('supervisor.heartbeatTimeoutMs') ?? 45000,
          maxMemoryMB: this.config.get('supervisor.maxMemoryMB') ?? 450,
          maxEventLoopLagMs: this.config.get('supervisor.maxEventLoopLagMs') ?? 5000,
        })
      : { status: 'HEALTHY', ageMs: 0 }
    const supOnline = Boolean(supStatus && supStatus.state !== 'STOPPED')
    const termuxPaths = resolveTermuxPaths()
    const termuxSvcStatus = isTermuxEnvironment()
      ? fs.existsSync(termuxPaths.runFile)
        ? 'INSTALLED'
        : 'NOT_INSTALLED'
      : 'DESKTOP/LINUX'
    const lastRecText = supStatus?.lastRecoveryReason
      ? `${supStatus.lastRecoveryReason.slice(0, 26)}`
      : 'nenhuma'

    const supBox = box(
      'SUPERVISOR',
      [
        this.#row(
          'SUPERVISOR / PROC',
          `${supOnline ? th.ok('ONLINE') : th.muted('STANDALONE')} • ${th.ok('RUNNING')} (PID ${process.pid})`
        ),
        this.#row(
          'HEALTH / HEARTBEAT',
          `${healthEval.status === 'HEALTHY' ? th.ok(healthEval.status) : th.warn(healthEval.status)} • ${
            hb ? `${Math.round((Date.now() - hb.ts) / 1000)}s atrás` : 'ativo'
          }`
        ),
        this.#row(
          'RESTARTS / MOTIVO',
          th.value(`${supStatus?.totalRestarts ?? 0} • ${lastRecText}`)
        ),
        this.#row(
          'WATCHDOG / BOOT',
          th.value(
            `${supOnline && supStatus?.watchdogEnabled !== false ? 'ACTIVE' : 'PASSIVE'} • AUTOSTART ${
              this.config.get('supervisor.autoStart') ? 'ON' : 'OFF'
            } • WAKE ${supStatus?.wakeLockActive ? 'ON' : 'OFF'}`
          )
        ),
        this.#row('TERMUX SERVICE', th.value(termuxSvcStatus)),
      ],
      width,
      boxOpts
    )

    const variants = [
      { logo: true, logs: this.maxLogLines, sys: true, res: true, sup: true },
      { logo: true, logs: 4, sys: true, res: true, sup: true },
      { logo: false, logs: 4, sys: true, res: true, sup: true },
      { logo: false, logs: 4, sys: true, res: true, sup: false },
      { logo: false, logs: 3, sys: true, res: false, sup: false },
      { logo: false, logs: 3, sys: false, res: false, sup: false },
    ]

    for (const variant of variants) {
      const logCount = Math.max(MIN_LOG_LINES, Math.min(variant.logs, this.maxLogLines))
      const logEntries = this.logBuffer.slice(-logCount)
      const logLines = logEntries.map((entry) => {
        const paint = th.log[entry.level] ?? th.log.info
        return paint(truncate(entry.line, width - 6))
      })
      while (logLines.length < logCount) logLines.push(th.muted('—'))
      const logBox = box(t('dashboard.logs'), logLines, width, boxOpts)

      const lines = [
        ...(variant.logo ? headerFull : headerCompact),
        ...connBox,
        ...(variant.sup ? supBox : []),
        ...(variant.sys ? sysBox : []),
        ...(variant.res ? resBox : []),
        ...actBox,
        ...logBox,
        footer,
      ]
      if (lines.length <= rows - 1) return lines
    }

    const fallback = [...headerCompact, ...connBox, ...actBox, footer]
    return fallback.slice(0, Math.max(1, rows - 1))
  }

  /** Constrói e escreve apenas as linhas alteradas (renderização diferencial). */
  render() {
    if (!this.running) return
    const rows = process.stdout.rows || 44
    const columns = process.stdout.columns || 80
    const lines = this.buildFrame(rows, columns)
    this.#writeDiff(lines)
  }

  #writeDiff(lines) {
    const parts = []
    const maxLen = Math.max(lines.length, this.prevFrameLines.length)

    for (let i = 0; i < maxLen; i += 1) {
      const nextLine = lines[i] ?? ''
      if (this.prevFrameLines[i] !== nextLine) {
        parts.push(`${ansi.moveTo(i + 1, 1)}${ansi.clearLine}${nextLine}`)
      }
    }

    if (parts.length > 0) {
      process.stdout.write(parts.join(''))
    }
    this.prevFrameLines = lines
  }
}
