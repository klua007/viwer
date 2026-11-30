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
import { ROOT_DIR, APP_VERSION, RELEASE_CHANNELS } from '../constants.js'
import { compareSemver } from '../utils/semver.js'
import { divider, color } from '../utils/text.js'
import { createBackup, restoreBackup, pruneBackups, isProtectedPath } from './backup.js'
import { runMigrations } from './migrations.js'
import { loadConfig } from '../config/Config.js'
import { getBaileys } from '../lib/baileys.js'
import { gitExecOptions, isGitAuthError, remoteBranchRefspec } from '../utils/git.js'

const WIDTH = 62
const DEPENDENCY_FILES = new Set(['package.json', 'package-lock.json', '.npmrc'])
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
  const normalized = originUrl.toLowerCase().replace(/\.git$/, '')
  const expectedSlug = `${expectedOwner}/${expectedRepo}`.toLowerCase()
  if (normalized.includes(expectedSlug)) {
    return { ok: true }
  }
  return {
    ok: false,
    reason: `remoto origin (${originUrl}) difere do oficial configurado (${expectedSlug})`,
  }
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
    this.branch = 'main'
  }

  async run() {
    this.#panel()
    try {
      this.config = await loadConfig()

      const channel = await this.#resolveChannel()
      if (!channel) return 0

      step('Verificando versão e integridade do repositório...')
      detail(`instalada: v${APP_VERSION}`)
      this.previousCommit = this.#requireGitState()
      this.#checkOrigin()

      step('Buscando atualizações...')
      await this.#checkInternet()
      const remote = await this.#fetchRemote(channel.branch)
      detail(`disponível: v${remote.version} (${channel.label})`)

      step('Comparando arquivos e changelog...')
      const decision = this.#compareVersions(remote.version)
      if (decision === 'up-to-date') {
        process.stdout.write(`\n${color.green('O Viewer já está atualizado.')}\n`)
        return 0
      }

      const changelog = this.#readChangelog(channel.branch)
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
      const depsChanged = changes.some((file) => DEPENDENCY_FILES.has(file))
      if (depsChanged) this.#installDependencies()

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
    const channel = RELEASE_CHANNELS[name]
    if (!channel) {
      process.stdout.write(color.red(`Canal desconhecido: "${name}". Opções: stable, beta, dev.\n`))
      return null
    }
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
    if (!check.ok && !this.force) {
      throw new Error(`${check.reason} (use --force se estiver usando fork autorizado)`)
    }
    if (!check.ok) detail(`aviso de origem: ${check.reason}`)
  }

  #ensureCleanTrackedTree() {
    const dirty = git(['status', '--porcelain', '--untracked-files=no'])
    if (dirty && !this.force) {
      throw new Error(
        'há modificações locais não commitadas em arquivos rastreados. Salve/reverta antes de atualizar ou use --force'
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

  async #fetchRemote(branch) {
    this.branch = branch
    git(['fetch', '--depth', '1', 'origin', remoteBranchRefspec(branch)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let raw
    try {
      raw = git(['show', `origin/${branch}:package.json`], { stdio: ['pipe', 'pipe', 'ignore'] })
    } catch {
      throw new Error(`branch "${branch}" não contém package.json (canal ainda não publicado?)`)
    }
    const pkg = JSON.parse(raw)
    if (!pkg.version) throw new Error('package.json remoto sem versão')
    return { version: pkg.version, ref: `origin/${branch}` }
  }

  #compareVersions(remoteVersion) {
    const cmp = compareSemver(remoteVersion, APP_VERSION)
    if (cmp === 0 && !this.force) return 'up-to-date'
    if (cmp < 0 && !this.force) {
      process.stdout.write(
        color.yellow(
          `Versão remota (v${remoteVersion}) é anterior à instalada (v${APP_VERSION}). `
        ) + color.gray('Use --force para aplicar mesmo assim.\n')
      )
      return 'up-to-date'
    }
    return 'apply'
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
    // Atualização não-destrutiva: tenta fast-forward; apenas com --force alinha árvore rastreada.
    try {
      git(['merge', '--ff-only', `origin/${this.branch}`])
    } catch (ffError) {
      if (!this.force) {
        throw new Error(
          `não foi possível avançar em fast-forward (${ffError.message}). Use --force após backup`
        )
      }
      git(['checkout', `origin/${this.branch}`, '--', '.'])
    }
    this.applied = true
    detail('arquivos atualizados com proteção de dados do usuário')
  }

  #installDependencies() {
    step('Instalando dependências alteradas...')
    try {
      execFileSync('npm', ['install', '--no-audit', '--no-fund'], {
        cwd: ROOT_DIR,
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
    getBaileys()
    detail('arquivos, módulos e biblioteca validados')
  }

  #runPostUpdateTests() {
    try {
      execFileSync('npm', ['test', '--silent'], {
        cwd: ROOT_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120000,
      })
      detail('suíte de testes pós-atualização aprovada')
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
      rolledBack: this.applied,
    })
    if (!this.applied) {
      process.stdout.write(color.gray('Nenhuma alteração havia sido aplicada.\n'))
      return 1
    }
    try {
      process.stdout.write(color.yellow('Restaurando estado anterior (rollback automático)...\n'))
      git(['checkout', this.previousCommit, '--', '.'])
      if (this.backupEntry) restoreBackup(this.backupEntry.dir)
      process.stdout.write(color.green('Estado anterior restaurado. Nenhum dado foi perdido.\n'))
    } catch (rollbackError) {
      process.stdout.write(
        color.red(`Rollback falhou: ${rollbackError.message}. `) +
          color.gray(`Backup disponível em: ${this.backupEntry?.dir ?? 'backups/'}\n`)
      )
    }
    return 1
  }
}
