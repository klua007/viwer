/**
 * @file src/doctor/DoctorService.js
 * @module doctor
 *
 * DOCTOR V3 (`./doctor.sh`)
 *
 * - Classifica verificações em `OK`, `WARNING`, `ERROR`, `CRITICAL`.
 * - Separa explicitamente diagnóstico (`--diagnose-only`) de correções seguras
 *   e reversíveis (`--fix`: diretórios, permissões, limpeza de órfãos, config).
 * - Nunca remove sessões ou dados do usuário silenciosamente.
 * - Gera relatórios em texto e JSON sanitizado (`--json`).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ROOT_DIR, APP_VERSION, NODE_VERSION, RELEASE_CHANNELS } from '../constants.js'
import { getBaileysVersion, getBaileys } from '../lib/baileys.js'
import { compareSemver } from '../utils/semver.js'
import { diskSpace, cleanupTempFiles, restrictPermissionsSync } from '../utils/fs.js'
import { defaults, CONFIG_FILE_NAME, CONFIG_SAMPLE_NAME } from '../config/defaults.js'
import { mergeConfig, detectUnknownKeys } from '../config/Config.js'
import { formatBytes } from '../utils/text.js'
import { gitExecOptions, isGitAuthError, remoteBranchRefspec } from '../utils/git.js'
import { diagnoseStorage } from '../viewer/storage.js'

export const Severity = Object.freeze({
  OK: 'OK',
  WARNING: 'WARNING',
  ERROR: 'ERROR',
  CRITICAL: 'CRITICAL',
})

class CheckResult {
  constructor(severity, name, message, suggestion = '', autoFixed = false) {
    this.severity = severity
    this.name = name
    this.message = message
    this.suggestion = suggestion
    this.autoFixed = autoFixed
  }
}

export class DoctorService {
  /**
   * @param {object} [options]
   * @param {boolean} [options.fix=false] Executa correções seguras e reversíveis.
   * @param {boolean} [options.json=false] Emite saída em JSON sanitizado.
   * @param {boolean} [options.offline=false] Pula verificações de rede/git remoto.
   */
  constructor({ fix = false, json = false, offline = false } = {}) {
    this.fix = fix
    this.json = json
    this.offline = offline
    /** @type {CheckResult[]} */
    this.results = []
  }

  async run() {
    this.results = []
    if (!this.json) this.#header()

    await this.#checkNode()
    await this.#checkNpm()
    await this.#checkGit()
    await this.#checkBaileys()
    await this.#checkFiles()
    await this.#checkDirectoriesAndPermissions()
    await this.#checkMediaStorage()
    await this.#checkConfig()
    await this.#checkDatabase()
    await this.#checkSession()
    await this.#checkTempOrphans()
    if (!this.offline) await this.#checkWaVersion()
    await this.#checkDisk()
    await this.#checkResources()
    await this.#checkTermux()
    if (!this.offline) await this.#checkUpdates()

    if (this.json) {
      process.stdout.write(this.exportReport('json') + '\n')
    } else {
      this.#report()
    }

    return this.results.some(
      (r) => r.severity === Severity.ERROR || r.severity === Severity.CRITICAL
    )
      ? 1
      : 0
  }

  exportReport(format = 'text') {
    const summary = {
      ok: this.results.filter((r) => r.severity === Severity.OK).length,
      warning: this.results.filter((r) => r.severity === Severity.WARNING).length,
      error: this.results.filter((r) => r.severity === Severity.ERROR).length,
      critical: this.results.filter((r) => r.severity === Severity.CRITICAL).length,
    }
    const payload = {
      tool: 'Viewer Doctor V3',
      version: APP_VERSION,
      generatedAt: new Date().toISOString(),
      mode: this.fix ? 'diagnose+safe-fix' : 'diagnose-only',
      platform: `${os.platform()}/${os.arch()}`,
      node: NODE_VERSION,
      summary,
      checks: this.results.map((r) => ({
        severity: r.severity,
        name: r.name,
        message: r.message,
        suggestion: r.suggestion || null,
        autoFixed: r.autoFixed,
      })),
    }

    if (format === 'json') return JSON.stringify(payload, null, 2)

    const lines = [`VIEWER DOCTOR V3 (v${APP_VERSION}) — modo: ${payload.mode}`]
    for (const r of this.results) {
      const fx = r.autoFixed ? ' [CORRIGIDO]' : ''
      lines.push(`[${r.severity}] ${r.name}: ${r.message}${fx}`)
      if (r.suggestion) lines.push(`   ↳ ${r.suggestion}`)
    }
    lines.push(
      `Resumo: ${summary.ok} OK • ${summary.warning} WARNING • ${summary.error} ERROR • ${summary.critical} CRITICAL`
    )
    return lines.join('\n')
  }

  #add(result) {
    this.results.push(result)
  }

  #header() {
    const line = '═'.repeat(42)
    process.stdout.write(
      `\n${line}\n      VIEWER DOCTOR V3 (v${APP_VERSION})\n${line}\n` +
        `Modo: ${this.fix ? 'Diagnóstico + Correções Seguras' : 'Somente Diagnóstico'}\n\n`
    )
  }

  async #checkNode() {
    const cmp = compareSemver(NODE_VERSION, '20.0.0')
    if (cmp >= 0) {
      this.#add(new CheckResult(Severity.OK, 'Node.js', `v${NODE_VERSION}`))
    } else {
      this.#add(
        new CheckResult(
          Severity.CRITICAL,
          'Node.js',
          `v${NODE_VERSION} (mínimo: v20 LTS)`,
          'Instale o Node.js LTS 20+: https://nodejs.org'
        )
      )
    }
  }

  async #checkNpm() {
    try {
      const { execFileSync } = await import('node:child_process')
      const version = execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim()
      this.#add(new CheckResult(Severity.OK, 'npm', `v${version}`))
    } catch {
      this.#add(
        new CheckResult(
          Severity.WARNING,
          'npm',
          'não encontrado',
          'npm acompanha o Node.js — reinstale o Node.js LTS'
        )
      )
    }
  }

  async #checkGit() {
    try {
      const { execFileSync } = await import('node:child_process')
      const version = execFileSync('git', ['--version'], { encoding: 'utf8' }).trim()
      this.#add(new CheckResult(Severity.OK, 'git', version))
    } catch {
      this.#add(
        new CheckResult(
          Severity.WARNING,
          'git',
          'não encontrado',
          'Sem git o ./update.sh não funciona. No Termux: pkg install git'
        )
      )
    }
  }

  async #checkBaileys() {
    try {
      getBaileys()
      this.#add(new CheckResult(Severity.OK, 'Baileys', `boruto_vk7-baileys v${getBaileysVersion()}`))
    } catch (error) {
      this.#add(
        new CheckResult(
          Severity.CRITICAL,
          'Baileys',
          'não carregável',
          `Execute: npm ci (${error.message.slice(0, 60)})`
        )
      )
    }
  }

  async #checkFiles() {
    const critical = ['index.js', 'package.json', 'src/bootstrap.js', 'update.sh', 'doctor.sh']
    const missing = critical.filter((file) => !fs.existsSync(path.join(ROOT_DIR, file)))
    if (missing.length === 0) {
      this.#add(
        new CheckResult(Severity.OK, 'Arquivos', `${critical.length} arquivos essenciais presentes`)
      )
    } else {
      this.#add(
        new CheckResult(
          Severity.CRITICAL,
          'Arquivos',
          `ausentes: ${missing.join(', ')}`,
          'Reinstale o Viewer ou restaure via git'
        )
      )
    }
  }

  async #checkDirectoriesAndPermissions() {
    const dirs = ['session', 'data', 'logs', 'backups', 'tmp', 'plugins']
    const missing = dirs.filter((d) => !fs.existsSync(path.join(ROOT_DIR, d)))

    if (missing.length === 0) {
      this.#add(new CheckResult(Severity.OK, 'Diretórios', 'todos presentes'))
    } else if (this.fix) {
      for (const dir of missing) {
        const target = path.join(ROOT_DIR, dir)
        fs.mkdirSync(target, { recursive: true })
        if (dir === 'session' || dir === 'data' || dir === 'logs') {
          restrictPermissionsSync(target, 0o700)
        }
      }
      this.#add(
        new CheckResult(Severity.WARNING, 'Diretórios', `criados: ${missing.join(', ')}`, '', true)
      )
    } else {
      this.#add(
        new CheckResult(
          Severity.WARNING,
          'Diretórios',
          `ausentes: ${missing.join(', ')}`,
          'Execute `./doctor.sh --fix` ou `npm start` para criar'
        )
      )
    }

    const probe = path.join(ROOT_DIR, '.doctor-probe')
    try {
      fs.writeFileSync(probe, 'ok')
      fs.unlinkSync(probe)
      this.#add(new CheckResult(Severity.OK, 'Permissões', 'escrita na pasta do projeto'))
    } catch {
      this.#add(
        new CheckResult(
          Severity.ERROR,
          'Permissões',
          'sem permissão de escrita',
          'Verifique as permissões da pasta (No Termux: termux-setup-storage)'
        )
      )
    }
  }

  async #checkMediaStorage() {
    let saveDir = defaults.media.saveDir
    let minFreeMB = defaults.media.minFreeSpaceMB
    try {
      const cfgFile = path.join(ROOT_DIR, CONFIG_FILE_NAME)
      if (fs.existsSync(cfgFile)) {
        const parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
        if (parsed?.media?.saveDir) saveDir = parsed.media.saveDir
        if (Number.isFinite(parsed?.media?.minFreeSpaceMB)) minFreeMB = parsed.media.minFreeSpaceMB
      }
    } catch {
      /* usa padrão */
    }
    const resolved = path.isAbsolute(saveDir) ? saveDir : path.join(ROOT_DIR, saveDir)
    const diag = await diagnoseStorage(resolved, { testWrite: true, minFreeSpaceMB: minFreeMB })
    if (diag.ok) {
      this.#add(
        new CheckResult(
          Severity.OK,
          'Armazenamento Mídia',
          `${diag.resolvedDir} (${diag.location?.kind ?? 'local'}, teste escrita/SHA-256/limpeza OK)`
        )
      )
    } else {
      this.#add(
        new CheckResult(
          diag.state === 'PERMISSION_DENIED' || diag.state === 'NO_SPACE'
            ? Severity.ERROR
            : Severity.WARNING,
          'Armazenamento Mídia',
          diag.error || 'falha no teste de escrita',
          diag.suggestion || 'Verifique media.saveDir em viewer.config.json'
        )
      )
    }
  }

  async #checkConfig() {
    const file = path.join(ROOT_DIR, CONFIG_FILE_NAME)
    if (!fs.existsSync(file)) {
      if (this.fix) {
        const sample = path.join(ROOT_DIR, CONFIG_SAMPLE_NAME)
        if (fs.existsSync(sample)) {
          fs.copyFileSync(sample, file)
          restrictPermissionsSync(file, 0o600)
          this.#add(
            new CheckResult(
              Severity.WARNING,
              'Configuração',
              'criada a partir do modelo oficial',
              '',
              true
            )
          )
          return
        }
      }
      this.#add(
        new CheckResult(
          Severity.WARNING,
          'Configuração',
          'arquivo ausente (será criado no próximo início)',
          'Execute `./doctor.sh --fix` ou `npm start`'
        )
      )
      return
    }

    try {
      const user = JSON.parse(fs.readFileSync(file, 'utf8'))
      const issues = []
      mergeConfig(defaults, user, (keyPath, reason) => issues.push(`${keyPath} (${reason})`))
      const unknown = detectUnknownKeys(defaults, user)
      if (issues.length || unknown.length) {
        const shown = [...issues, ...unknown.map((u) => `${u} (desconhecida)`)].slice(0, 3).join(', ')
        this.#add(
          new CheckResult(
            Severity.WARNING,
            'Configuração',
            `${issues.length + unknown.length} divergência(s): ${shown}`,
            'Execute `npm run config:fix` para alinhar sem perder preferências'
          )
        )
      } else {
        this.#add(new CheckResult(Severity.OK, 'Configuração', 'consistente'))
      }
    } catch {
      this.#add(
        new CheckResult(
          Severity.ERROR,
          'Configuração',
          'JSON inválido',
          'Corrija o viewer.config.json (ou faça backup e recrie do modelo)'
        )
      )
    }
  }

  async #checkDatabase() {
    const file = path.join(ROOT_DIR, 'data', 'viewer.db.json')
    if (!fs.existsSync(file)) {
      this.#add(
        new CheckResult(Severity.OK, 'Banco de dados', 'ainda não criado (normal no primeiro uso)')
      )
      return
    }
    try {
      JSON.parse(fs.readFileSync(file, 'utf8'))
      this.#add(new CheckResult(Severity.OK, 'Banco de dados', 'íntegro'))
    } catch {
      this.#add(
        new CheckResult(
          Severity.ERROR,
          'Banco de dados',
          'corrompido — será isolado no próximo início',
          'O Viewer preserva a cópia .corrupt e inicia com banco vazio'
        )
      )
    }
  }

  async #checkSession() {
    const creds = path.join(ROOT_DIR, 'session', 'creds.json')
    if (!fs.existsSync(creds)) {
      this.#add(
        new CheckResult(
          Severity.WARNING,
          'Sessão',
          'não pareado ainda',
          'Execute o Viewer e siga o Pairing Code'
        )
      )
      return
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(creds, 'utf8'))
      if (!parsed || typeof parsed !== 'object') throw new Error('formato inválido')
      this.#add(new CheckResult(Severity.OK, 'Sessão', 'credenciais íntegras'))
    } catch {
      this.#add(
        new CheckResult(
          Severity.ERROR,
          'Sessão',
          'credenciais ilegíveis/corrompidas (nenhuma sessão foi removida)',
          'Use o Session Doctor PRO (`npm run doctor`) para reset assistido e novo pareamento'
        )
      )
    }
  }

  async #checkTempOrphans() {
    const tmpDir = path.join(ROOT_DIR, 'tmp')
    if (!fs.existsSync(tmpDir)) return
    const orphans = fs.readdirSync(tmpDir).filter((f) => f.startsWith('viewer-'))
    if (!orphans.length) {
      this.#add(new CheckResult(Severity.OK, 'Temporários', 'sem arquivos órfãos'))
      return
    }
    if (this.fix) {
      const removed = await cleanupTempFiles(tmpDir, 60 * 60 * 1000)
      this.#add(
        new CheckResult(
          Severity.WARNING,
          'Temporários',
          `${orphans.length} arquivo(s) encontrado(s), ${removed} antigo(s) removido(s)`,
          '',
          removed > 0
        )
      )
    } else {
      this.#add(
        new CheckResult(
          Severity.WARNING,
          'Temporários',
          `${orphans.length} arquivo(s) em tmp/`,
          'Execute `./doctor.sh --fix` para limpar órfãos antigos'
        )
      )
    }
  }

  async #checkWaVersion() {
    const sources = [
      'https://api.github.com/repos/WhiskeySockets/Baileys/contents/src/Defaults/baileys-version.json',
      'https://web.whatsapp.com/check-update?version=2.3000.1000000000&platform=web',
    ]
    for (const url of sources) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(4000) })
        if (response.ok) {
          this.#add(new CheckResult(Severity.OK, 'Versão WA', 'fontes de versão acessíveis'))
          return
        }
      } catch {
        /* tenta próxima */
      }
    }
    this.#add(
      new CheckResult(
        Severity.WARNING,
        'Versão WA',
        'fontes inacessíveis — será usada a versão embutida',
        'Se o WhatsApp recusar a conexão (405), verifique a internet/rede'
      )
    )
  }

  async #checkDisk() {
    const space = await diskSpace(ROOT_DIR)
    if (!space) {
      this.#add(new CheckResult(Severity.WARNING, 'Disco', 'não foi possível medir', ''))
      return
    }
    const free = formatBytes(space.free)
    if (space.free < 20 * 1024 * 1024) {
      this.#add(
        new CheckResult(
          Severity.CRITICAL,
          'Disco',
          `apenas ${free} livres`,
          'Libere espaço: mídias precisam de área temporária'
        )
      )
    } else if (space.free < 100 * 1024 * 1024) {
      this.#add(
        new CheckResult(
          Severity.WARNING,
          'Disco',
          `pouco espaço: ${free} livres`,
          'Libere espaço para downloads confortáveis'
        )
      )
    } else {
      this.#add(new CheckResult(Severity.OK, 'Disco', `${free} livres`))
    }
  }

  async #checkResources() {
    const freeMem = os.freemem()
    const load = os.loadavg()[0].toFixed(2)
    if (freeMem < 80 * 1024 * 1024) {
      this.#add(
        new CheckResult(
          Severity.WARNING,
          'Memória',
          `apenas ${formatBytes(freeMem)} livres`,
          'Considere usar o perfil `low-resource` em viewer.config.json'
        )
      )
    } else {
      this.#add(
        new CheckResult(Severity.OK, 'Memória', `${formatBytes(freeMem)} livres (carga CPU: ${load})`)
      )
    }
  }

  async #checkTermux() {
    const isTermux = process.env.PREFIX?.includes('com.termux') || process.platform === 'android'
    if (!isTermux) return
    const storageOk = fs.existsSync(path.join(os.homedir(), 'storage'))
    if (storageOk) {
      this.#add(new CheckResult(Severity.OK, 'Termux', 'acesso a armazenamento configurado'))
    } else {
      this.#add(
        new CheckResult(
          Severity.WARNING,
          'Termux',
          'permissões de armazenamento ausentes',
          'Execute: termux-setup-storage'
        )
      )
    }
  }

  async #checkUpdates() {
    const channel = RELEASE_CHANNELS.stable
    const { execFileSync } = await import('node:child_process')

    try {
      execFileSync(
        'git',
        ['fetch', '--depth', '1', 'origin', remoteBranchRefspec(channel.branch)],
        gitExecOptions({ cwd: ROOT_DIR, timeout: 10000 })
      )
    } catch (error) {
      const auth = isGitAuthError(error)
      this.#add(
        new CheckResult(
          Severity.WARNING,
          'Atualização',
          auth ? 'não verificada (sem acesso ao repositório)' : 'não verificada (offline ou sem git)',
          auth ? 'Autentique o git ou confira update.repoOwner/repoName' : ''
        )
      )
      return
    }

    try {
      const raw = execFileSync(
        'git',
        ['show', `origin/${channel.branch}:package.json`],
        gitExecOptions({ cwd: ROOT_DIR, stdio: ['ignore', 'pipe', 'ignore'] })
      )
      const remote = JSON.parse(raw).version
      if (remote && compareSemver(remote, APP_VERSION) > 0) {
        this.#add(
          new CheckResult(
            Severity.WARNING,
            'Atualização',
            `v${remote} disponível (instalada: v${APP_VERSION})`,
            'Execute: ./update.sh'
          )
        )
      } else {
        this.#add(new CheckResult(Severity.OK, 'Atualização', 'sem atualizações pendentes'))
      }
    } catch {
      this.#add(
        new CheckResult(
          Severity.WARNING,
          'Atualização',
          `branch "${channel.branch}" não publica package.json`
        )
      )
    }
  }

  #report() {
    const icons = {
      [Severity.OK]: '✔',
      [Severity.WARNING]: '⚠',
      [Severity.ERROR]: '✖',
      [Severity.CRITICAL]: '‼',
    }
    process.stdout.write('──────────────────────────────────────────\n')
    for (const severity of [Severity.OK, Severity.WARNING, Severity.ERROR, Severity.CRITICAL]) {
      const group = this.results.filter((r) => r.severity === severity)
      if (!group.length) continue
      process.stdout.write(`\n${severity} (${group.length})\n`)
      for (const result of group) {
        const fixed = result.autoFixed ? ' (corrigido com segurança)' : ''
        process.stdout.write(`  ${icons[severity]} ${result.name}: ${result.message}${fixed}\n`)
        if (result.suggestion) process.stdout.write(`      ↳ ${result.suggestion}\n`)
      }
    }
    process.stdout.write('\n' + this.exportReport('text').split('\n').pop() + '\n\n')
  }
}
