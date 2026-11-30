/**
 * @file src/bootstrap.js
 * @module bootstrap
 *
 * Orquestra a inicialização do Viewer V2 usando LifecycleManager, ErrorHandler,
 * InstanceLock (anti-duplicidade) e HeartbeatEmitter (supervisão 24/7).
 */

import path from 'node:path'
import { bus } from './core/EventBus.js'
import { ErrorHandler } from './core/ErrorHandler.js'
import { LifecycleManager } from './core/Lifecycle.js'
import { EVENTS, APP_NAME, APP_VERSION, ROOT_DIR, EXIT_CODES } from './constants.js'
import { announce } from './terminal/banner.js'
import { Dashboard } from './terminal/Dashboard.js'
import { loadConfig } from './config/Config.js'
import { configureLogger, createLogger, closeLogger } from './logger/index.js'
import { configureNotifications } from './notifications/index.js'
import { Database } from './database/Database.js'
import { Stats } from './stats/Stats.js'
import { MessageCache } from './cache/MessageCache.js'
import { RecoveryPipeline } from './viewer/pipeline.js'
import { registerEventBridge } from './events/index.js'
import { Connection } from './connection/Connection.js'
import { PluginLoader } from './plugins/PluginLoader.js'
import { MenuManager } from './menu/index.js'
import { InstanceLock } from './supervisor/InstanceLock.js'
import { HeartbeatEmitter } from './supervisor/Heartbeat.js'
import { getBaileys, getBaileysVersion } from './lib/baileys.js'
import { cleanupOrphanSaveTemps, diagnoseStorage } from './viewer/storage.js'
import { ensureDir, cleanupTempFiles } from './utils/fs.js'
import { setLanguage, t } from './i18n/index.js'

const log = createLogger('NÚCLEO')

const runtime = {
  lifecycle: null,
  errorHandler: null,
  config: null,
  db: null,
  cache: null,
  stats: null,
  pipeline: null,
  connection: null,
  plugins: null,
  menu: null,
  dashboard: null,
  instanceLock: null,
  heartbeat: null,
  unbridgeEvents: null,
  stopping: false,
}

export async function bootstrap() {
  announce(`${APP_NAME} v${APP_VERSION} — ${t('app.starting')}`)

  runtime.errorHandler = new ErrorHandler({
    onFatal: (reason) => void shutdown(reason, EXIT_CODES.GENERIC_ERROR),
  })
  registerSafetyNets(runtime.errorHandler)

  bus.safeOn('viewer:internal-error', ({ event, error }) => {
    runtime.errorHandler?.handle(error, `eventbus:${event}`)
  })

  // ── Verificando dependências ────────────────────────────────────────────
  announce(t('app.checkingDependencies'), 'pending')
  try {
    getBaileys()
  } catch (error) {
    log.error(`falha crítica de dependência: ${error.message}`)
    process.exit(EXIT_CODES.DEPENDENCY_ERROR)
  }
  announce(`${t('app.checkingDependencies')} (Baileys ${getBaileysVersion()})`)

  // ── Carregando configuração e infraestrutura ────────────────────────────
  announce(t('app.loadingModules'), 'pending')
  runtime.config = await loadConfig()
  const config = runtime.config
  setLanguage(config.get('viewer.language'))
  configureLogger(config.get('logs'))
  configureNotifications(config.get('notifications'))

  const runtimeDir = config.resolvePath(config.get('supervisor.runtimeDir') || 'data/runtime')
  await ensureDir(runtimeDir)

  // ── Proteção contra execução duplicada (serviço + npm start simultâneos) ─
  runtime.instanceLock = new InstanceLock({
    lockFile: path.join(runtimeDir, 'viewer.pid'),
    role: 'viewer',
    expectedHints: ['index.js'],
  })
  const lockRes = runtime.instanceLock.acquire({
    supervised: process.env.VIEWER_SUPERVISED === '1',
  })
  if (!lockRes.acquired) {
    const holderPid = lockRes.holder?.pid ?? '?'
    const holderCmd = lockRes.holder?.cmdline ? ` [${lockRes.holder.cmdline}]` : ''
    log.error(
      `outra instância do Viewer já está ativa (PID ${holderPid}${holderCmd}). ` +
        'Use `./viewerctl status` para inspecionar ou `./viewerctl stop` antes de iniciar outra.'
    )
    closeLogger()
    process.exit(EXIT_CODES.DUPLICATE_INSTANCE)
  }
  if (lockRes.staleCleaned) {
    log.warn('lock obsoleto de execução anterior removido automaticamente')
  }

  for (const dirKey of ['connection.sessionDir', 'media.tempDir', 'logs.dir', 'database.file']) {
    const value = config.get(dirKey)
    const target =
      dirKey === 'database.file'
        ? path.dirname(config.resolvePath(value))
        : config.resolvePath(value)
    await ensureDir(target)
  }

  const cleanedTemp = await cleanupTempFiles(config.resolvePath(config.get('media.tempDir')), 0)
  if (cleanedTemp > 0) log.info(`${cleanedTemp} arquivo(s) temporário(s) órfão(s) removido(s)`)
  const saveDirPath = config.resolvePath(config.get('media.saveDir') || 'media/saved')
  const cleanedPartial = await cleanupOrphanSaveTemps(saveDirPath)
  if (cleanedPartial > 0) log.info(`${cleanedPartial} arquivo(s) parcial(is) .tmp removido(s) de ${saveDirPath}`)

  runtime.db = new Database({
    file: config.resolvePath(config.get('database.file')),
    saveIntervalMs: config.get('database.saveIntervalMs'),
  })
  runtime.cache = new MessageCache({
    maxEntries: config.get('cache.maxEntries'),
    ttlMs: config.get('cache.ttlMinutes') * 60 * 1000,
    sweepIntervalMs: config.get('cache.sweepIntervalSeconds') * 1000,
  })
  runtime.connection = new Connection({ config })
  runtime.stats = new Stats({ db: runtime.db, persist: false })

  const lifecycle = new LifecycleManager({ stopTimeoutMs: 6000 })
  runtime.lifecycle = lifecycle

  lifecycle.register('database', {
    critical: true,
    init: async () => {
      await runtime.db.load()
      runtime.stats = new Stats({ db: runtime.db, persist: config.get('stats.persist') })
    },
    start: () => runtime.db.start(),
    stop: () => runtime.db.close(),
  })

  lifecycle.register('cache', {
    critical: true,
    stop: () => runtime.cache.close(),
  })

  lifecycle.register('pipeline', {
    critical: true,
    init: async () => {
      runtime.pipeline = new RecoveryPipeline({
        cache: runtime.cache,
        stats: runtime.stats,
        config,
        getSocket: () => runtime.connection.getSocket(),
        getSelfJid: () => runtime.connection.getSelfJid(),
      })
      const saveToDisk = config.get('media.saveToDisk') !== false
      if (saveToDisk) {
        const diag = await diagnoseStorage(
          config.resolvePath(config.get('media.saveDir') || 'media/saved'),
          {
            testWrite: true,
            minFreeSpaceMB: Number(config.get('media.minFreeSpaceMB') ?? 25),
          }
        )
        runtime.pipeline.applyStorageDiagnostic(diag)
        if (!diag.ok) {
          log.warn(`alerta de armazenamento: ${diag.error}${diag.suggestion ? ` — ${diag.suggestion}` : ''}`)
        } else {
          log.info(`armazenamento validado: ${diag.resolvedDir} (${diag.location?.kind ?? 'local'})`)
        }
      }
      runtime.unbridgeEvents = registerEventBridge({
        pipeline: runtime.pipeline,
        cache: runtime.cache,
        stats: runtime.stats,
        config,
      })
    },
    stop: () => {
      runtime.unbridgeEvents?.()
      runtime.pipeline?.close()
    },
  })

  lifecycle.register('menu', {
    critical: false,
    init: () => {
      runtime.menu = new MenuManager({
        config,
        stats: runtime.stats,
        connection: runtime.connection,
        cache: runtime.cache,
        db: runtime.db,
        pipeline: runtime.pipeline,
        lifecycle,
      })
    },
    start: async () => {
      if (config.get('menu.enabled') !== false) {
        await runtime.menu?.start()
      }
    },
    stop: async () => runtime.menu?.stop(),
  })

  lifecycle.register('plugins', {
    critical: false,
    init: async () => {
      runtime.plugins = new PluginLoader({
        config,
        stats: runtime.stats,
        menu: runtime.menu,
      })
      if (runtime.menu) runtime.menu.plugins = runtime.plugins
      announce(t('app.loadingPlugins'), 'pending')
      await runtime.plugins.loadAll()
      announce(t('app.loadingPlugins'))
    },
    stop: async () => runtime.plugins?.stopAll(),
  })

  lifecycle.register('connection', {
    critical: true,
    init: async () => {
      announce(t('app.preparingConnection'), 'pending')
      await runtime.connection.preparePairing()
      announce(t('app.preparingConnection'))
    },
    start: async () => runtime.connection.start(),
    stop: async () => runtime.connection.close(),
  })

  lifecycle.register('heartbeat', {
    critical: false,
    start: () => {
      runtime.heartbeat = new HeartbeatEmitter({
        file: path.join(runtimeDir, 'heartbeat.json'),
        intervalMs: config.get('supervisor.heartbeatIntervalMs') ?? 10000,
        collectProvider: () => ({
          connection: runtime.connection.getStatus(),
          db: runtime.db.getHealth(),
          lifecycle: lifecycle.getStatuses(),
        }),
      })
      runtime.heartbeat.start()
    },
    stop: () => runtime.heartbeat?.stop(),
  })

  lifecycle.register('dashboard', {
    critical: false,
    start: () => {
      runtime.dashboard = new Dashboard({
        config,
        connection: runtime.connection,
        stats: runtime.stats,
        cache: runtime.cache,
        lifecycle,
        db: runtime.db,
        plugins: runtime.plugins,
        pipeline: runtime.pipeline,
      })
      runtime.dashboard.start()
    },
    stop: () => runtime.dashboard?.stop(),
  })

  await lifecycle.initAll()
  announce(t('app.loadingModules'))
  await lifecycle.startAll()

  bus.emit(EVENTS.STARTED, { startedAt: runtime.stats.startedAt, root: ROOT_DIR })
  log.info('sistema operacional')
}

export async function shutdown(reason = 'sinal recebido', exitCode = EXIT_CODES.OK) {
  if (runtime.stopping) return
  runtime.stopping = true
  bus.emit(EVENTS.STOPPING, { reason })
  log.info(`${t('app.shutdown')} (${reason})`)

  try {
    await runtime.lifecycle?.stopAll()
    if (runtime.config) {
      await cleanupTempFiles(runtime.config.resolvePath(runtime.config.get('media.tempDir')), 0)
    }
  } catch (error) {
    log.error(`erro durante encerramento: ${error.message}`)
  } finally {
    runtime.instanceLock?.release()
  }

  bus.emit(EVENTS.STOPPED)
  closeLogger()
  setTimeout(() => process.exit(exitCode), 300).unref()
}

function registerSafetyNets(errorHandler) {
  process.on('uncaughtException', (error) => {
    errorHandler.handle(error, 'uncaughtException')
  })
  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason))
    errorHandler.handle(err, 'unhandledRejection')
  })
  process.on('SIGINT', () => void shutdown('SIGINT', EXIT_CODES.OK))
  process.on('SIGTERM', () => void shutdown('SIGTERM', EXIT_CODES.OK))

  bus.safeOn(EVENTS.STOPPING, ({ reason }) => {
    if (reason === 'logged-out') {
      void shutdown('sessão encerrada', EXIT_CODES.SESSION_INVALID)
    }
  })
}
