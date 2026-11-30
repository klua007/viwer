#!/usr/bin/env node
/**
 * @file scripts/supervisor.js
 * Processo supervisor independente do Viewer V2 (Watchdog 24/7).
 */

import { loadConfig } from '../src/config/Config.js'
import { configureLogger } from '../src/logger/index.js'
import { Supervisor } from '../src/supervisor/Supervisor.js'

const isDaemon = process.argv.includes('--daemon')

// Evita ruído duplicado do logger interno do núcleo dentro do supervisor
configureLogger({ level: 'silent', fileEnabled: false, dir: 'logs', maxFileSizeMB: 1, maxFiles: 1 })

const config = await loadConfig()
if (config.get('supervisor.enabled') === false) {
  process.stderr.write('[SUPERVISOR] supervisor desativado em viewer.config.json (supervisor.enabled=false)\n')
  process.exit(1)
}

const supervisor = new Supervisor({
  config,
  consoleOutput: !isDaemon,
})

let shuttingDown = false
async function handleStop(signal) {
  if (shuttingDown) return
  shuttingDown = true
  await supervisor.stop(signal)
  process.exit(0)
}

process.on('SIGINT', () => void handleStop('SIGINT'))
process.on('SIGTERM', () => void handleStop('SIGTERM'))
process.on('SIGHUP', () => void handleStop('SIGHUP'))

try {
  await supervisor.start()
} catch (error) {
  process.stderr.write(`[SUPERVISOR] falha ao iniciar: ${error.message}\n`)
  process.exit(1)
}
