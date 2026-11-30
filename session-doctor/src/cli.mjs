#!/usr/bin/env node
/**
 * CLI do Session Doctor PRO.
 */
import path from 'node:path'
import process from 'node:process'
import readline from 'node:readline'

import { config, STATUS_LABEL } from './config.mjs'
import { SessionManager, normalizePhone } from './session-manager.mjs'

const argv = process.argv.slice(3)
const command = process.argv[2] || 'doctor'

function flag(name, fallback = true) {
  const on = argv.includes(`--${name}`)
  const off = argv.includes(`--no-${name}`)
  if (on) return true
  if (off) return false
  return fallback
}

function value(name) {
  const i = argv.indexOf(`--${name}`)
  if (i >= 0 && argv[i + 1]) return argv[i + 1]
  const inline = argv.find((a) => a.startsWith(`--${name}=`))
  return inline ? inline.split('=')[1] : undefined
}

async function confirmInteractive(promptText) {
  if (flag('confirm', false) || flag('yes', false)) return true
  if (!process.stdin.isTTY) return false
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await new Promise((resolve) => rl.question(`${promptText} [s/N] `, resolve))
    return /^s(sim)?$/i.test(answer.trim())
  } finally {
    rl.close()
  }
}

const sessionDir = path.resolve(value('dir') || process.env.SESSION_DIR || config.sessionDir)
const diagnoseOnly = flag('diagnose-only', config.diagnoseOnly)
const manager = new SessionManager({
  sessionDir,
  logLevel: value('log') || 'silent',
  diagnoseOnly
})

const HELP = `
Session Doctor PRO — WhatsApp (Baileys)

Uso:
  npm run doctor  [-- --dir <pasta> --diagnose-only]  Diagnóstico completo da sessão
  npm run report  [-- --format json|text]             Exporta relatório sanitizado
  npm run reset   [-- --dir <pasta> --purge --store --confirm]  Redefinição assistida
  npm run pair    [-- --phone 55DDDNÚMERO --dir <pasta> --no-wipe --confirm]
  npm start                                           Painel web seguro (127.0.0.1)
`

async function runDoctor() {
  const report = await manager.diagnose({ skipNetwork: flag('skip-network', false) })
  const line = '─'.repeat(70)
  console.log(line)
  console.log('SESSION DOCTOR PRO — DIAGNÓSTICO DA SESSÃO')
  console.log(line)
  console.log(`saúde          : ${report.health.toUpperCase()}`)
  console.log(`lib            : @boruto_vk7/baileys ${report.lib}`)
  console.log(`node           : ${report.node}`)
  console.log(`pasta analisada: ${report.sessionDir}`)
  console.log(`permissões     : leitura=${report.permissions.readable} escrita=${report.permissions.writable} modo=${report.permissions.modeOctal || 'n/a'}`)
  console.log(`existe?        : ${report.dir.exists ? `sim (${report.dir.files} arquivos, ${(report.dir.totalBytes / 1024).toFixed(1)} KB)` : 'não'}`)
  if (report.dir.creds) {
    const c = report.dir.creds
    console.log(`creds.registered: ${c.registered}`)
    console.log(`conta gravada   : ${c.meMasked || '—'}`)
    console.log(`última gravação : ${new Date(c.mtime).toLocaleString('pt-BR')}`)
  }
  if (report.dir.credsError) console.log(`ERRO nas creds  : ${report.dir.credsError}`)

  console.log(line)
  if (!report.problems.length) console.log('Nada suspeito encontrado.')
  for (const p of report.problems) {
    const icon = p.severity === 'error' ? '✖' : p.severity === 'warn' ? '⚠' : p.severity === 'ok' ? '✔' : 'ℹ'
    console.log(`${icon} ${p.title}`)
    console.log(`   ${p.detail}`)
    console.log(`   ➜ ${p.fix}`)
    console.log('')
  }
  if (report.others.length) {
    console.log(line)
    console.log('Outras pastas com cara de sessão:')
    for (const o of report.others) console.log(`  • ${o.path} (${o.files} itens, registered=${o.registered})`)
  }
  console.log(line)
}

async function runReport() {
  const format = value('format') === 'text' ? 'text' : 'json'
  const out = await manager.exportSanitizedReport(format, { skipNetwork: flag('skip-network', false) })
  console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 2))
}

async function runReset() {
  const purge = flag('purge', false)
  const wipeStore = flag('store', false)
  const ok = await confirmInteractive(`Confirmar redefinição da sessão em "${manager.sessionDir}"${purge ? ' (DEFINITIVO)' : ' (mover para .trash/)'}?`)
  if (!ok) {
    console.log('Operação cancelada: confirmação explícita não fornecida (use --confirm em scripts).')
    process.exitCode = 1
    return
  }
  const res = await manager.wipe({ purge, wipeStore, confirm: true })
  console.log('\nSessão redefinida com segurança. Próximo passo: parear novamente.')
  return res
}

async function runPair() {
  const phone = normalizePhone(value('phone') || process.env.WA_PHONE || '')
  const wipe = flag('wipe', false)
  let confirmWipe = false
  if (wipe) {
    confirmWipe = await confirmInteractive(`Apagar/arquivar a sessão em "${manager.sessionDir}" antes de parear?`)
    if (!confirmWipe) {
      console.log('Cancelado: redefinição sem confirmação não é permitida.')
      process.exit(1)
    }
  }
  manager.pendingPhone = phone || null
  await manager.start({ wipe, confirmWipe, phone: phone || null })

  const done = new Promise((resolve) => {
    const check = setInterval(() => {
      const s = manager.status
      if (s === 'open') {
        clearInterval(check)
        resolve('open')
      } else if (s === 'error') {
        clearInterval(check)
        resolve('error')
      }
    }, 500)
    setTimeout(() => {
      clearInterval(check)
      resolve('timeout')
    }, 5 * 60 * 1000)
  })

  const result = await done
  if (result === 'open') {
    console.log('\n✅ SESSÃO RECRIADA!')
    console.log(`   Creds: ${manager.sessionDir}`)
    await manager.stop()
    process.exit(0)
  }
  console.log(`\nResultado do pareamento: ${result}`)
  await manager.stop()
  process.exit(result === 'error' ? 1 : 2)
}

switch (command) {
  case 'doctor':
    await runDoctor()
    break
  case 'report':
    await runReport()
    break
  case 'reset':
    await runReset()
    break
  case 'pair':
    await runPair()
    break
  case 'help':
  case '--help':
  case '-h':
    console.log(HELP)
    break
  default:
    console.log(`Comando desconhecido: ${command}`)
    console.log(HELP)
    process.exitCode = 1
}

console.log(`(status atual: ${STATUS_LABEL[manager.status] || manager.status})`)
