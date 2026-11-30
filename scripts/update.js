#!/usr/bin/env node
/**
 * @file scripts/update.js
 * Motor do comando oficial de atualização: `./update.sh`.
 *
 * Opções:
 *   --dry-run         simula sem alterar arquivos;
 *   --force           permite atualizar mesmo com divergências/downgrade;
 *   --channel=<nome>  escolhe canal (stable|beta|dev);
 *   --skip-tests      pula validação pós-update.
 */

import { UpdateService } from '../src/updater/UpdateService.js'
import { configureLogger } from '../src/logger/index.js'

configureLogger({ level: 'silent', fileEnabled: false, dir: 'logs', maxFileSizeMB: 1, maxFiles: 1 })

const args = process.argv.slice(2)
const channelArg = args.find((a) => a.startsWith('--channel='))
const channel = channelArg ? channelArg.split('=')[1] : null

const service = new UpdateService({
  dryRun: args.includes('--dry-run'),
  force: args.includes('--force'),
  skipTests: args.includes('--skip-tests'),
  channel,
})

service.run().then((code) => process.exit(code))
