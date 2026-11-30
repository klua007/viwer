/**
 * @file src/bootstrap.js
 * @module bootstrap
 *
 * Orquestra a inicialização do Viewer V2 usando LifecycleManager e ErrorHandler:
 *   - inicialização em estágios (config, db, stats, cache, connection, pipeline, menu, plugins, dashboard)
 *   - limpeza de temporários órfãos na inicialização e encerramento
 *   - encerramento gracioso em ordem reversa com timeouts
 *   - contenção de falhas não fatais e desligamento limpo em falhas fatais
 */

import path from 'node:path'
import { bus } from './core/EventBus.js'
import { ErrorHandler } from './core/ErrorHandler.js'
import { LifecycleManager } from './core/Lifecycle.js'
import { EVENTS, APP_NAME, APP_VERSION, ROOT_DIR } from './constants.js'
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
import { getBaileys, getBaileysVersion } from './lib/baileys.js'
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
  unbridgeEvents: null,
  stopping: false,
}

export async function bootstrap() {
  announce(`${APP_NAME} v${APP_VERSION} — ${t('app.starting')}`)

  runtime.errorHandler = new ErrorHandler({
    onFatal: (reason) => void shutdown(reason),
  })
  registerSafetyNets(runtime.errorHandler)

  bus.safeOn('viewer:internal-error', ({ event, error }) => {
    runtime.errorHandler?.handle(error, `eventbus:${event}`)
  })

  // ── Verificando dependências ────────────────────────────────────────────
  announce(t('app.checkingDependencies'), 'pending')
  getBaileys()
  announce(`${t('app.checkingDependencies')} (Baileys ${getBaileysVersion()})`)

  // ── Carregando configuração e infraestrutura ────────────────────────────
  announce(t('app.loadingModules'), 'pending')
  runtime.config = await loadConfig()
  const config = runtime.config
  setLanguage(config.get('viewer.language'))
  configureLogger(config.get('logs'))
  configureNotifications(config.get('notifications'))

  for (const dirKey of ['connection.sessionDir', 'media.tempDir', 'logs.dir', 'database.file']) {
    const value = config.get(dirKey)
    const target =
      dirKey === 'database.file'
        ? path.dirname(config.resolvePath(value))
        : config.resolvePath(value)
    await ensureDir(target)
  }

  // Remove arquivos temporários órfãos de execuções interrompidas
  const cleanedTemp = await cleanupTempFiles(config.resolvePath(config.get('media.tempDir')), 0)
  if (cleanedTemp > 0) log.info(`${cleanedTemp} arquivo(s) temporário(s) órfão(s) removido(s)`)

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
    init: () => {
      runtime.pipeline = new RecoveryPipeline({
        cache: runtime.cache,
        stats: runtime.stats,
        config,
        getSocket: () => runtime.connection.getSocket(),
        getSelfJid: () => runtime.connection.getSelfJid(),
      })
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

export async function shutdown(reason = 'sinal recebido') {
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
  }

  bus.emit(EVENTS.STOPPED)
  closeLogger()
  setTimeout(() => process.exit(0), 300).unref()
}

function registerSafetyNets(errorHandler) {
  process.on('uncaughtException', (error) => {
    errorHandler.handle(error, 'uncaughtException')
  })
  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason))
    errorHandler.handle(err, 'unhandledRejection')
  })
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))

  bus.safeOn(EVENTS.STOPPING, ({ reason }) => {
    if (reason === 'logged-out') void shutdown('sessão encerrada')
  })
}
