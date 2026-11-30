#!/usr/bin/env node
/**
 * @file scripts/doctor.js
 * Motor do comando oficial de diagnóstico: `./doctor.sh`.
 *
 * Opções:
 *   --fix            executa apenas correções seguras e reversíveis;
 *   --diagnose-only  somente diagnóstico (padrão);
 *   --json           emite relatório sanitizado em JSON;
 *   --offline        pula verificações de rede/remoto.
 */

import { DoctorService } from '../src/doctor/DoctorService.js'

const args = process.argv.slice(2)
const fix = args.includes('--fix') && !args.includes('--diagnose-only')
const json = args.includes('--json')
const offline = args.includes('--offline')

new DoctorService({ fix, json, offline })
  .run()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`[VIEWER DOCTOR] falha inesperada: ${error.message}`)
    process.exit(1)
  })
