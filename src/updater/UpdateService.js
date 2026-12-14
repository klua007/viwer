/**
 * @file src/updater/UpdateService.js
 * @module updater
 *
 * UPDATE ENGINE V3 (`./update.sh`)
 *
 * - Suporte aos canais `stable`, `beta` e `dev`.
 * - Verificação de origem do repositório (`repoOwner/repoName`), árvore limpa,
 *   SemVer e exibição de changelog antes de aplicar.
 * - Modo `--dry-run` completo (sem alterar nenhum arquivo).
 * - Backup obrigatório protegendo `session/`, `data/`, `viewer.config.json`, `plugins/`.
 * - Atualização não-destrutiva (`git merge --ff-only` / rollback limpo, sem force push).
 * - Reinstalação condicional de dependências e execução de testes pós-update com
 *   rollback automático em caso de falha.
 * - Histórico persistente em `data/update-history.json`.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ROOT_DIR, APP_VERSION } from '../constants.js'
import { divider, color } from '../utils/text.js'
import { createBackup, restoreBackup, pruneBackups, isProtectedPath } from './backup.js'
import { runMigrations } from './migrations.js'
import { loadConfig } from '../config/Config.js'
import { gitExecOptions, isGitAuthError } from '../utils/git.js'

import { getReleaseChannel, resolveRelease, decideReleaseUpdate } from './release.js'

const WIDTH = 62
const DEPENDENCY_FILES = new Set(['package.json', 'package-lock.json', '.npmrc'])
const DOCTOR_DEPENDENCY_FILES = new Set([...DEPENDENCY_FILES].map((file) => `session-doctor/${file}`))
const CRITICAL_FILES = ['index.js', 'package.json', 'src/bootstrap.js', 'src/constants.js']
const HISTORY_FILE = path.join(ROOT_DIR, 'data', 'update-history.json')

function git(args, opts = {}) {
  return execFileSync('git', args, gitExecOptions({ cwd: ROOT_DIR, ...opts })).trim()
}

function step(text) {
  process.stdout.write(`\n${color.cyan('▸')} ${text}\n`)
}

function detail(text) {
  process.stdout.write(`   ${color.gray(text)}\n`)
}

/** Valida que a URL do remoto `origin` pertence ao repositório esperado. */
export function verifyOriginIntegrity(originUrl, expectedOwner, expectedRepo) {
  if (!originUrl || !expectedOwner || !expectedRepo) return { ok: false, reason: 'URL ou repositório ausente' }
  const expectedSlug = `${expectedOwner}/${expectedRepo}`.toLowerCase()
  let slug = ''
  const scp = /^git@github\.com:([^/]+\/[^/]+)$/i.exec(originUrl)
  if (scp) {
    slug = scp[1]
  } else {
    try {
      const url = new URL(originUrl)
      if (['https:', 'ssh:'].includes(url.protocol) && url.hostname === 'github.com' && !url.search && !url.hash && !url.port) {
        slug = url.pathname.replace(/^\//, '')
      }
    } catch {
      // URL inválida.
    }
  }
  const ok = slug.replace(/\.git$/i, '').toLowerCase() === expectedSlug
  return ok ? { ok: true } : { ok: false, reason: 'origin difere do repositório GitHub configurado' }
}

export function recordUpdateHistory(entry, historyFile = HISTORY_FILE) {
  try {
    fs.mkdirSync(path.dirname(historyFile), { recursive: true })
    let list = []
    if (fs.existsSync(historyFile)) {
      const parsed = JSON.parse(fs.readFileSync(historyFile, 'utf8'))
      if (Array.isArray(parsed)) list = parsed
    }
    list.push({ at: new Date().toISOString(), ...entry })
    if (list.length > 50) list = list.slice(-50)
    fs.writeFileSync(historyFile, JSON.stringify(list, null, 2) + '\n')
  } catch {
    /* melhor esforço */
  }
}

export class UpdateService {
  constructor({ dryRun = false, force = false, channel = null, skipTests = false } = {}) {
    this.dryRun = dryRun
    this.force = force
    this.channelOverride = channel
    this.skipTests = skipTests
    this.previousCommit = null
    this.backupEntry = null
    this.config = null
    this.applied = false
    this.changedDependencyScopes = []
    this.branch = 'main'
  }

  async run() {
    this.#panel()
    try {
      this.config = await loadConfig()

      const channel = await this.#resolveChannel()
      if (!channel) return 1

      step('Verificando versão e integridade do repositório...')
      detail(`instalada: v${APP_VERSION}`)
      this.previousCommit = this.#requireGitState()
      this.#checkOrigin()

      step('Buscando atualizações...')
      await this.#checkInternet()
      const remote = resolveRelease(channel, (args) => git(args, { timeout: 120000 }))
      this.branch = remote.branch
      detail(`branch selecionada: ${remote.branch}`)
      detail(`disponível: v${remote.version} (${channel.label})`)

      step('Comparando arquivos e changelog...')
      const decision = decideReleaseUpdate({ installedVersion: APP_VERSION, remoteVersion: remote.version, force: this.force, currentCommit: this.previousCommit, remoteRef: remote.ref, git })
      if (decision === 'up-to-date') {
        process.stdout.write(`\n${color.green('O Viewer já está atualizado.')}\n`)
        return 0
      }

      const changelog = this.#readChangelog(remote.branch)
      if (changelog.length) {
        detail('alterações recentes:')
        for (const line of changelog.slice(0, 8)) detail(`  • ${line}`)
      }

      const changes = this.#listChanges()
      detail(`${changes.length} arquivo(s) com alteração`)
      for (const file of changes.slice(0, 15)) detail(`  ${file}`)
      if (changes.length > 15) detail(`  ... e mais ${changes.length - 15}`)

      if (this.dryRun) {
        process.stdout.write(`\n${color.yellow('[dry-run] Nenhuma alteração foi aplicada.')}\n`)
        return 0
      }

      this.#ensureCleanTrackedTree()

      step('Criando backup seguro (credenciais e dados protegidos)...')
      const backupDir = this.config.resolvePath(this.config.get('update.backupDir'))
      this.backupEntry = createBackup({ backupDir, toVersion: remote.version })
      detail(
        `backup em backups/${path.basename(this.backupEntry.dir)} (${this.backupEntry.items.length} itens)`
      )

      step('Aplicando atualização incremental...')
      this.#applyUpdate(changes)
      if (changes.some((file) => DEPENDENCY_FILES.has(file))) this.changedDependencyScopes.push(ROOT_DIR)
      if (changes.some((file) => DOCTOR_DEPENDENCY_FILES.has(file))) this.changedDependencyScopes.push(path.join(ROOT_DIR, 'session-doctor'))
      for (const scope of this.changedDependencyScopes) this.#installDependencies(scope)

      step('Executando migrações...')
      const executed = runMigrations({
        fromVersion: APP_VERSION,
        toVersion: remote.version,
        log: detail,
      })
      detail(executed ? `${executed} migração(ões) executada(s)` : 'nenhuma migração pendente')

      step('Validando instalação e testes...')
      this.#validate(remote.version)
      if (!this.skipTests) this.#runPostUpdateTests()

      step('Finalizando...')
      pruneBackups(backupDir, this.config.get('update.keepBackups'))
      recordUpdateHistory({
        status: 'success',
        channel: channel.label,
        fromVersion: APP_VERSION,
        toVersion: remote.version,
        fromCommit: this.previousCommit.slice(0, 8),
      })

      process.stdout.write(`\n${color.green('Atualização concluída com sucesso.')}\n`)
      process.stdout.write(
        color.gray('Reinicie o Viewer (npm start) se ele estiver em execução.\n')
      )
      return 0
    } catch (error) {
      return this.#fail(error)
    }
  }

  #panel() {
    process.stdout.write('\n' + color.cyan(divider(WIDTH - 24)) + '\n')
    process.stdout.write(color.bold(color.cyan('           VIEWER UPDATE V3\n')))
    process.stdout.write(color.cyan(divider(WIDTH - 24)) + '\n')
  }

  async #resolveChannel() {
    const name = String(this.channelOverride || this.config.get('update.channel') || 'stable').toLowerCase()
    const channel = getReleaseChannel(name)
    detail(`canal: ${channel.label} (${channel.branch})`)
    return channel
  }

  #requireGitState() {
    if (!fs.existsSync(path.join(ROOT_DIR, '.git'))) {
      throw new Error(
        'instalação sem repositório git. Reinstale via: git clone <repositório oficial>'
      )
    }
    const commit = git(['rev-parse', 'HEAD'])
    try {
      git(['remote', 'get-url', 'origin'])
    } catch {
      throw new Error(
        'remoto "origin" ausente. Configure: git remote add origin <repositório oficial>'
      )
    }
    detail(`commit atual: ${commit.slice(0, 8)}`)
    return commit
  }

  #checkOrigin() {
    const originUrl = git(['remote', 'get-url', 'origin'])
    const owner = this.config.get('update.repoOwner')
    const repo = this.config.get('update.repoName')
    const check = verifyOriginIntegrity(originUrl, owner, repo)
    if (!check.ok) {
      throw new Error(`${check.reason}`)
    }
  }

  #ensureCleanTrackedTree() {
    const dirty = git(['status', '--porcelain', '--untracked-files=no'])
    if (dirty) {
      throw new Error(
        'há modificações locais não commitadas em arquivos rastreados. Salve as alterações antes de atualizar'
      )
    }
  }

  async #checkInternet() {
    try {
      execFileSync(
        'git',
        ['ls-remote', 'origin', 'HEAD'],
        gitExecOptions({ cwd: ROOT_DIR, timeout: 15000 })
      )
    } catch (error) {
      if (isGitAuthError(error)) {
        throw new Error(
          'repositório remoto inacessível: falta credencial git ou permissão.'
        )
      }
      throw new Error('sem conexão com a internet (repositório inacessível)')
    }
  }

  #readChangelog(branch) {
    try {
      const out = git(['log', '--oneline', '-n', '10', `HEAD..origin/${branch}`])
      return out
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
    } catch {
      return []
    }
  }

  #listChanges() {
    const output = git(['diff', '--name-only', 'HEAD', `origin/${this.branch}`])
    return output
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !isProtectedPath(line))
  }

  #applyUpdate() {
    // Nunca sobrescreve uma árvore divergente, nem com --force.
    git(['merge', '--ff-only', `origin/${this.branch}`])
    this.applied = true
    detail('arquivos atualizados por fast-forward')
  }

  #installDependencies(cwd) {
    step('Instalando dependências alteradas...')
    try {
      execFileSync('npm', ['ci', '--no-audit', '--no-fund'], {
        cwd,
        stdio: 'inherit',
      })
    } catch (error) {
      throw new Error(`falha ao instalar dependências: ${error.message}`)
    }
  }

  #validate(expectedVersion) {
    for (const file of CRITICAL_FILES) {
      if (!fs.existsSync(path.join(ROOT_DIR, file))) {
        throw new Error(`arquivo essencial ausente após atualização: ${file}`)
      }
    }
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'))
    if (pkg.version !== expectedVersion && !this.force) {
      throw new Error(`versão inesperada após atualização (${pkg.version} != ${expectedVersion})`)
    }
    execFileSync(process.execPath, ['--check', 'index.js'], {
      cwd: ROOT_DIR, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
    })
    detail('arquivos essenciais e sintaxe do ponto de entrada validados')
  }

  #runPostUpdateTests() {
    try {
      execFileSync('npm', ['test', '--silent'], {
        cwd: ROOT_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120000,
      })
      execFileSync('npm', ['run', 'session-doctor:test', '--silent'], {
        cwd: ROOT_DIR, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000,
      })
      detail('suítes do Viewer e Session Doctor aprovadas')
    } catch (error) {
      throw new Error(`testes pós-atualização falharam: ${error.message}`)
    }
  }

  #fail(error) {
    process.stdout.write(`\n${color.red(`Falha: ${error.message}`)}\n`)
    recordUpdateHistory({
      status: 'failed',
      fromVersion: APP_VERSION,
      error: error.message,
      rollbackAttempted: this.applied,
    })
    if (!this.applied) {
      process.stdout.write(color.gray('Nenhuma alteração havia sido aplicada.\n'))
      return 1
    }
    try {
      process.stdout.write(color.yellow('Restaurando estado anterior (rollback automático)...\n'))
      git(['reset', '--keep', this.previousCommit])
      if (this.backupEntry) restoreBackup(this.backupEntry.dir)
      for (const scope of this.changedDependencyScopes) this.#installDependencies(scope)
      recordUpdateHistory({ status: 'rollback-completed', fromVersion: APP_VERSION })
      process.stdout.write(color.green('Rollback do código e restauração do backup concluídos. Verifique as dependências.\n'))
    } catch (rollbackError) {
      process.stdout.write(
        color.red(`Rollback falhou: ${rollbackError.message}. `) +
          color.gray(`Backup disponível em: ${this.backupEntry?.dir ?? 'backups/'}\n`)
      )
    }
    return 1
  }
}
