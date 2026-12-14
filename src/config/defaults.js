/**
 * @file src/config/defaults.js
 * @module config/defaults
 *
 * Valores padrão e perfis de operação da Configuração V2 do Viewer.
 */

export const CONFIG_FILE_NAME = 'viewer.config.json'
export const CONFIG_SAMPLE_NAME = 'viewer.config.sample.json'
export const CONFIG_SCHEMA_VERSION = 2

export const LEGACY_REPO_OWNERS = new Set(['yanrpoliveira3108-bit'])

/** Perfis pré-definidos de desempenho e recursos (inclusive Termux). */
export const CONFIG_PROFILES = Object.freeze({
  'low-resource': {
    label: 'LOW RESOURCE',
    overrides: {
      'media.maxConcurrent': 1,
      'media.maxQueueSize': 20,
      'cache.maxEntries': 200,
      'cache.ttlMinutes': 720,
      'dashboard.refreshMs': 3000,
      'dashboard.logLines': 5,
      'database.saveIntervalMs': 45000,
      'logs.level': 'info',
    },
  },
  balanced: {
    label: 'BALANCED',
    overrides: {
      'media.maxConcurrent': 2,
      'media.maxQueueSize': 50,
      'cache.maxEntries': 500,
      'cache.ttlMinutes': 1440,
      'dashboard.refreshMs': 2000,
      'dashboard.logLines': 8,
      'database.saveIntervalMs': 30000,
      'logs.level': 'info',
    },
  },
  performance: {
    label: 'PERFORMANCE',
    overrides: {
      'media.maxConcurrent': 4,
      'media.maxQueueSize': 100,
      'cache.maxEntries': 1000,
      'cache.ttlMinutes': 2880,
      'dashboard.refreshMs': 1000,
      'dashboard.logLines': 10,
      'database.saveIntervalMs': 15000,
      'logs.level': 'info',
    },
  },
  debug: {
    label: 'DEBUG',
    overrides: {
      'media.maxConcurrent': 2,
      'media.maxQueueSize': 50,
      'cache.maxEntries': 500,
      'dashboard.refreshMs': 1500,
      'dashboard.logLines': 12,
      'database.saveIntervalMs': 10000,
      'logs.level': 'debug',
    },
  },
})

export const defaults = {
  schemaVersion: CONFIG_SCHEMA_VERSION,

  viewer: {
    language: 'pt-BR',
    theme: 'void-purple',
    profile: 'balanced',
  },

  connection: {
    authMode: 'pairing',
    phoneNumber: '',
    customPairingCode: '',
    sessionDir: 'session',
    browser: ['Ubuntu', 'Viewer', '2.0.0'],
    reconnect: {
      enabled: true,
      maxAttempts: 0,
      baseDelayMs: 3000,
      maxDelayMs: 60000,
    },
    syncFullHistory: false,
    markOnlineOnConnect: true,
  },

  features: {
    recoverOnReply: false,
    recoverOnReaction: false,
    recoverChannelsAuto: false,
    ordinaryMedia: { enabled: true, authorizedChats: [] },
    autoRecover: { enabled: false, types: [], groups: true, private: true },
  },

  media: {
    saveToDisk: true,
    saveDir: 'media/saved',
    organizeByType: true,
    tempDir: 'tmp',
    maxFileSizeMB: 200,
    maxConcurrent: 2,
    maxQueueSize: 50,
    downloadTimeoutMs: 180000,
    sendTimeoutMs: 180000,
    maxRetries: 2,
    retryDelayMs: 1500,
    minFreeSpaceMB: 25,
  },

  cache: {
    maxEntries: 500,
    ttlMinutes: 1440,
    sweepIntervalSeconds: 60,
  },

  logs: {
    level: 'info',
    fileEnabled: true,
    dir: 'logs',
    maxFileSizeMB: 5,
    maxFiles: 5,
    retentionDays: 14,
  },

  dashboard: {
    enabled: true,
    refreshMs: 2000,
    logLines: 8,
  },

  database: {
    file: 'data/viewer.db.json',
    saveIntervalMs: 30000,
  },

  stats: {
    persist: true,
  },

  update: {
    channel: 'stable',
    repoOwner: 'klua007',
    repoName: 'viwer',
    backupDir: 'backups',
    keepBackups: 5,
  },

  plugins: {
    enabled: true,
    dir: 'plugins',
  },

  menu: {
    enabled: true,
    adminJids: [],
  },

  notifications: {
    enabled: true,
    rateLimitMs: 10000,
    events: {
      'new-version': true,
      'critical-error': true,
      'database-corrupted': true,
      'low-disk-space': true,
      'session-expired': true,
      'update-completed': true,
    },
  },

  supervisor: {
    enabled: true,
    watchdogEnabled: true,
    heartbeatIntervalMs: 10000,
    heartbeatTimeoutMs: 45000,
    maxMemoryMB: 450,
    maxEventLoopLagMs: 5000,
    restartOnCrash: true,
    restartOnUnhealthy: true,
    baseRestartDelayMs: 3000,
    maxRestartDelayMs: 60000,
    restartBackoffMultiplier: 2,
    restartJitter: true,
    stableResetAfterMs: 300000,
    maxRestartsPerWindow: 10,
    restartWindowMs: 600000,
    autoStart: false,
    wakeLock: false,
    runtimeDir: 'data/runtime',
  },
}

export const PROTECTED_PATHS = Object.freeze([
  'session',
  'data',
  'media',
  'logs',
  'backups',
  'tmp',
  'viewer.config.json',
  'plugins',
  'node_modules',
  '.git',
])
