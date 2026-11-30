/**
 * @file src/menu/index.js
 * @module menu
 *
 * MENU INTERATIVO V2 (Terminal + WhatsApp)
 *
 * Comandos nativos:
 *   /menu, /status, /ping, /version, /help, /stats, /config, /health,
 *   /session, /plugins, /logs, /theme, /language, /backup, /about
 *
 * Segurança & Autorização:
 * - Comandos vindos do WhatsApp só são executados quando `fromMe === true`
 *   (ou se o remetente constar explicitamente em `adminJids`), bloqueando
 *   qualquer controle privilegiado por terceiros.
 * - Comandos destrutivos exigem token de confirmação explícito com expiração.
 * - Respostas nunca expõem tokens, chaves de sessão, códigos de pareamento
 *   ou números completos de telefone.
 */

import crypto from 'node:crypto'
import os from 'node:os'
import { bus } from '../core/EventBus.js'
import {
  EVENTS,
  APP_NAME,
  APP_VERSION,
  NODE_VERSION,
  RELEASE_CHANNELS,
  ROOT_DIR,
} from '../constants.js'
import { getBaileysVersion } from '../lib/baileys.js'
import { listThemes, normalizeThemeName } from '../terminal/theme.js'
import { getRecentEntries, createLogger } from '../logger/index.js'
import { formatUptime } from '../utils/time.js'
import { formatBytes } from '../utils/text.js'
import { processMemory } from '../utils/system.js'
import { setLanguage } from '../i18n/index.js'
import { diagnoseStorage } from '../viewer/storage.js'

const log = createLogger('MENU')

const CONFIRMATION_TTL_MS = 60_000

export function maskJid(jid) {
  if (!jid || typeof jid !== 'string') return 'desconhecido'
  const [user, server] = jid.split('@')
  if (!user || user.length <= 4) return `***@${server ?? 'wa'}`
  return `${user.slice(0, 2)}***${user.slice(-2)}@${server ?? 'wa'}`
}

export class MenuManager {
  /**
   * @param {object} deps Dependências.
   * @param {import('../config/Config.js').Config} deps.config Configuração.
   * @param {import('../stats/Stats.js').Stats} deps.stats Estatísticas.
   * @param {import('../connection/Connection.js').Connection} [deps.connection] Conexão.
   * @param {import('../cache/MessageCache.js').MessageCache} [deps.cache] Cache.
   * @param {import('../plugins/PluginLoader.js').PluginLoader} [deps.plugins] Plugins.
   * @param {import('../database/Database.js').Database} [deps.db] Banco.
   * @param {import('../viewer/pipeline.js').RecoveryPipeline} [deps.pipeline] Pipeline.
   * @param {import('../core/Lifecycle.js').LifecycleManager} [deps.lifecycle] Ciclo de vida.
   */
  constructor({
    config,
    stats,
    connection = null,
    cache = null,
    plugins = null,
    db = null,
    pipeline = null,
    lifecycle = null,
  } = {}) {
    this.config = config
    this.stats = stats
    this.connection = connection
    this.cache = cache
    this.plugins = plugins
    this.db = db
    this.pipeline = pipeline
    this.lifecycle = lifecycle

    this.enabled = false
    this.commands = new Map()
    this.pendingConfirmations = new Map()
    this.adminJids = new Set(
      Array.isArray(config?.get?.('menu.adminJids')) ? config.get('menu.adminJids') : []
    )
    this.waListener = null

    this.#registerBuiltins()
  }

  /** Registra um comando customizado (inclusive por plugins com permissão `menu:register`). */
  registerCommand(name, meta) {
    const clean = String(name || '')
      .trim()
      .toLowerCase()
      .replace(/^\/+/, '')
    if (!clean) throw new Error('nome de comando inválido')
    if (typeof meta === 'function') {
      this.commands.set(clean, { name: clean, description: '', privileged: true, handler: meta })
    } else {
      this.commands.set(clean, {
        name: clean,
        description: String(meta?.description ?? ''),
        privileged: meta?.privileged !== false,
        handler: meta.handler,
      })
    }
  }

  /** Verifica se o contexto de invocação é autorizado (local ou fromMe/admin). */
  isAuthorized(ctx = {}) {
    if (ctx.channel === 'terminal' || ctx.channel === 'internal') return true
    if (ctx.fromMe === true) return true
    const sender = ctx.senderJid || ctx.remoteJid
    if (sender && this.adminJids.has(sender)) return true
    return false
  }

  /** Inicia escuta de comandos vindos do WhatsApp (`EVENTS.WA_MESSAGE`). */
  async start() {
    if (this.enabled) return
    this.enabled = true

    this.waListener = bus.safeOn(EVENTS.WA_MESSAGE, async (parsed) => {
      if (!parsed?.text || !parsed.text.startsWith('/')) return
      const response = await this.executeCommand(parsed.text, {
        channel: 'whatsapp',
        fromMe: parsed.fromMe,
        remoteJid: parsed.remoteJid,
        senderJid: parsed.participant || parsed.remoteJid,
      })
      if (!response) return

      const sock = this.connection?.getSocket?.()
      const selfJid = this.connection?.getSelfJid?.()
      const targetJid = parsed.fromMe ? (selfJid || parsed.remoteJid) : null
      if (sock?.sendMessage && targetJid) {
        try {
          await sock.sendMessage(targetJid, { text: response })
        } catch (error) {
          log.warn(`falha ao enviar resposta de comando: ${error.message}`)
        }
      }
    })
  }

  async stop() {
    if (this.waListener) bus.safeOff(EVENTS.WA_MESSAGE, this.waListener)
    this.waListener = null
    this.pendingConfirmations.clear()
    this.enabled = false
  }

  /**
   * Executa um comando textual (ex.: `/status` ou `/theme matrix-green`).
   * @param {string} rawInput Texto do comando.
   * @param {object} [ctx] Contexto de origem (`channel`, `fromMe`, `remoteJid`, `senderJid`).
   * @returns {Promise<string|null>} Resposta formatada ou `null` quando bloqueado/ignorado.
   */
  async executeCommand(rawInput, ctx = { channel: 'terminal' }) {
    const trimmed = String(rawInput ?? '').trim()
    if (!trimmed.startsWith('/')) return null

    const parts = trimmed.slice(1).split(/\s+/)
    const cmdName = (parts.shift() || '').toLowerCase()
    const args = parts

    const cmd = this.commands.get(cmdName)
    if (!cmd) {
      if (!this.isAuthorized(ctx)) return null
      return `Comando desconhecido: /${cmdName}. Use /help para listar os comandos.`
    }

    if (cmd.privileged && !this.isAuthorized(ctx)) {
      log.warn(`comando privilegiado "/${cmdName}" bloqueado para terceiro`)
      return null
    }

    if (!this.isAuthorized(ctx)) {
      log.warn(`comando "/${cmdName}" bloqueado para terceiro não autorizado`)
      return null
    }

    try {
      bus.emit(EVENTS.MENU_COMMAND, { command: cmdName, channel: ctx.channel ?? 'terminal' })
      return await cmd.handler(args, ctx)
    } catch (error) {
      log.error(`erro ao executar /${cmdName}: ${error.message}`)
      return `Erro ao executar /${cmdName}: ${error.message}`
    }
  }

  #issueConfirmToken(action) {
    const now = Date.now()
    for (const [token, item] of this.pendingConfirmations) {
      if (now > item.expiresAt) this.pendingConfirmations.delete(token)
    }
    const token = crypto.randomBytes(3).toString('hex')
    this.pendingConfirmations.set(token, { action, expiresAt: now + CONFIRMATION_TTL_MS })
    return token
  }

  #consumeConfirmToken(action, token) {
    const entry = this.pendingConfirmations.get(token)
    if (!entry) return false
    if (Date.now() > entry.expiresAt || entry.action !== action) return false
    this.pendingConfirmations.delete(token)
    return true
  }

  #registerBuiltins() {
    this.registerCommand('menu', {
      description: 'Exibe o menu principal categorizado',
      privileged: true,
      handler: () =>
        [
          `*${APP_NAME} V2 — Menu Principal*`,
          '',
          '• *Sistema*: /status, /ping, /version, /health, /storage, /about',
          '• *Dados & Logs*: /stats, /logs, /backup',
          '• *Personalização*: /config, /theme, /language',
          '• *Sessão & Extensões*: /session, /plugins, /help',
        ].join('\n'),
    })

    this.registerCommand('help', {
      description: 'Lista todos os comandos disponíveis',
      privileged: true,
      handler: () => {
        const lines = ['*Comandos disponíveis:*']
        for (const cmd of this.commands.values()) {
          lines.push(`/${cmd.name} — ${cmd.description || 'comando de extensão'}`)
        }
        return lines.join('\n')
      },
    })

    this.registerCommand('ping', {
      description: 'Verifica responsividade e latência',
      privileged: true,
      handler: () => {
        const snap = this.stats?.snapshot?.()
        const uptime = snap ? formatUptime(Date.now() - snap.startedAt.getTime()) : '00:00:00'
        const conn = this.connection?.getStatus?.() ?? {}
        const latency = conn.lastLatencyMs != null ? `${conn.lastLatencyMs}ms` : 'instantâneo'
        return `Pong! Latência: ${latency} • Uptime: ${uptime}`
      },
    })

    this.registerCommand('version', {
      description: 'Versão do Viewer, canal, Node.js e Baileys',
      privileged: true,
      handler: () => {
        const ch = this.config?.get?.('update.channel') ?? 'stable'
        return [
          `${APP_NAME} v${APP_VERSION}`,
          `Canal: ${RELEASE_CHANNELS[ch]?.label ?? ch}`,
          `Node.js: v${NODE_VERSION}`,
          `Baileys: ${getBaileysVersion()}`,
        ].join('\n')
      },
    })

    this.registerCommand('status', {
      description: 'Estado da conexão, cache, fila e recursos',
      privileged: true,
      handler: () => {
        const conn = this.connection?.getStatus?.() ?? { state: 'unknown', machineState: 'UNKNOWN' }
        const q = this.pipeline?.getHealth?.() ?? { queue: { active: 0, pending: 0 }, circuit: { state: 'CLOSED' } }
        const ram = formatBytes(processMemory())
        return [
          `*Status Geral*`,
          `Conexão: ${conn.state} (${conn.machineState ?? 'N/A'})`,
          `Reconexões: ${conn.totalReconnects ?? 0}`,
          `Cache View Once: ${this.cache?.size ?? 0}`,
          `Fila: ${q.queue.active} ativas / ${q.queue.pending} pendentes • Circuito: ${q.circuit.state}`,
          `RAM: ${ram} / ${formatBytes(os.totalmem())}`,
        ].join('\n')
      },
    })

    this.registerCommand('stats', {
      description: 'Estatísticas da sessão e acumuladas',
      privileged: true,
      handler: () => {
        const snap = this.stats?.snapshot?.()
        if (!snap) return 'Estatísticas indisponíveis.'
        return [
          `*Estatísticas*`,
          `Sessão: ${snap.session.mediaRecovered} recuperadas, ${snap.session.errors} erros, ${snap.session.messagesProcessed} msgs`,
          `Total acumulado: ${snap.total.mediaRecovered} recuperadas, ${snap.total.errors} erros`,
          `Tempo médio de recuperação: ${snap.avgRecoveryMs}ms`,
        ].join('\n')
      },
    })

    this.registerCommand('config', {
      description: 'Resumo sanitizado da configuração',
      privileged: true,
      handler: (args) => {
        if (!this.config) return 'Configuração indisponível.'
        if (args[0] === 'reset') {
          const token = args[1]
          if (!token || !this.#consumeConfirmToken('config-reset', token)) {
            const newTok = this.#issueConfirmToken('config-reset')
            return `Confirmação necessária para restaurar padrões. Execute: /config reset ${newTok}`
          }
          if (typeof this.config.resetDefaults === 'function') {
            this.config.resetDefaults()
            return 'Configuração restaurada para os padrões (backup preservado).'
          }
          return 'Restauração não suportada nesta instância.'
        }

        const safeSummary = {
          idioma: this.config.get('viewer.language'),
          tema: this.config.get('viewer.theme'),
          canal: this.config.get('update.channel'),
          perfil: this.config.get('viewer.profile') ?? 'balanced',
          plugins: this.config.get('plugins.enabled'),
          metodoResposta: this.config.get('features.recoverOnReply'),
          metodoReacao: this.config.get('features.recoverOnReaction'),
          canaisAuto: this.config.get('features.recoverChannelsAuto'),
        }
        return `*Configuração Atual*\n${Object.entries(safeSummary)
          .map(([k, v]) => `• ${k}: ${v}`)
          .join('\n')}`
      },
    })

    this.registerCommand('health', {
      description: 'Diagnóstico de saúde de módulos, banco e fila',
      privileged: true,
      handler: () => {
        const mods = this.lifecycle?.getStatuses?.() ?? {}
        const modText = Object.keys(mods).length
          ? Object.entries(mods)
              .map(([n, s]) => `${n}:${s.status}`)
              .join(', ')
          : 'core ativo'
        const dbHealth = this.db?.getHealth?.() ?? { ok: true }
        return [
          `*Saúde do Sistema*`,
          `Módulos: ${modText}`,
          `Banco: ${dbHealth.ok === false ? 'degradado' : 'íntegro'}`,
          `Memória RSS: ${formatBytes(processMemory())}`,
        ].join('\n')
      },
    })

    this.registerCommand('storage', {
      description: 'Testa criação, gravação, validação SHA-256 e remoção no diretório de mídia',
      privileged: true,
      handler: async () => {
        const rawDir = this.config?.get?.('media.saveDir') || 'media/saved'
        const targetDir = this.config?.resolvePath
          ? this.config.resolvePath(rawDir)
          : rawDir
        const minMB = Number(this.config?.get?.('media.minFreeSpaceMB') ?? 25)
        const diag = await diagnoseStorage(targetDir, { testWrite: true, minFreeSpaceMB: minMB })
        this.pipeline?.applyStorageDiagnostic?.(diag)
        const metrics = this.pipeline?.getStorageMetrics?.()
        const lines = [
          `*Diagnóstico de Armazenamento*`,
          `Estado: ${diag.state} (${diag.ok ? 'escrita/validação/remoção OK' : 'FALHA'})`,
          `Destino: ${diag.resolvedDir ?? targetDir}`,
          `Tipo (Termux): ${diag.location?.kind ?? 'local'} — ${diag.location?.hint ?? ''}`,
          `Espaço livre: ${diag.freeBytes != null ? formatBytes(diag.freeBytes) : 'indisponível'}`,
          `Teste gravação/SHA-256/exclusão: ${diag.writeTestPassed ? 'APROVADO' : 'FALHOU'}`,
        ]
        if (metrics?.lastSavedFile) {
          lines.push(
            `Último salvo: ${metrics.lastSavedFile.name} (${formatBytes(metrics.lastSavedFile.sizeBytes)})`
          )
        }
        if (diag.error) lines.push(`Erro: ${diag.error}`)
        if (diag.suggestion) lines.push(`Como corrigir: ${diag.suggestion}`)
        return lines.join('\n')
      },
    })

    this.registerCommand('session', {
      description: 'Estado e integridade da sessão WhatsApp',
      privileged: true,
      handler: async (args) => {
        const conn = this.connection?.getStatus?.() ?? {}
        const jid = this.connection?.getSelfJid?.()
        if (args[0] === 'reset') {
          const token = args[1]
          if (!token || !this.#consumeConfirmToken('session-reset', token)) {
            const newTok = this.#issueConfirmToken('session-reset')
            return `Ação destrutiva: nenhuma sessão foi apagada. Para confirmar limpeza assistida, use: /session reset ${newTok}`
          }
          return 'Solicitação confirmada. Utilize o Session Doctor PRO (`npm run doctor`) para executar reset com backup seguro.'
        }
        return [
          `*Sessão WhatsApp*`,
          `Estado: ${conn.machineState ?? conn.state ?? 'desconhecido'}`,
          `Conta: ${maskJid(jid)}`,
          `Reconexões: ${conn.totalReconnects ?? 0}`,
          `Para diagnóstico completo sem alterações, execute: npm run doctor`,
        ].join('\n')
      },
    })

    this.registerCommand('plugins', {
      description: 'Lista plugins carregados e falhas isoladas',
      privileged: true,
      handler: async () => {
        if (!this.plugins) return 'Gerenciador de plugins não inicializado.'
        const diag = this.plugins.getDiagnostics
          ? await this.plugins.getDiagnostics()
          : { active: this.plugins.loaded ?? [], failed: this.plugins.failed ?? [] }
        const lines = [`*Plugins (${diag.active.length} ativos, ${diag.failed.length} falhos)*`]
        for (const p of diag.active) {
          lines.push(`• ${p.name} v${p.version} [${p.health ?? 'ok'}] (${(p.permissions ?? []).join(', ')})`)
        }
        for (const f of diag.failed) {
          lines.push(`• FALHA ${f.name}: ${f.error}`)
        }
        return lines.join('\n')
      },
    })

    this.registerCommand('logs', {
      description: 'Exibe os últimos registros sanitizados (opcional: /logs warn)',
      privileged: true,
      handler: (args) => {
        const levelFilter = args[0]?.toLowerCase()
        const entries = getRecentEntries(25)
          .filter((e) => !levelFilter || e.level === levelFilter)
          .slice(-8)
        if (!entries.length) return 'Nenhum registro recente para este filtro.'
        return entries.map((e) => e.line).join('\n')
      },
    })

    this.registerCommand('theme', {
      description: 'Lista ou alterna o tema do Dashboard (/theme <nome>)',
      privileged: true,
      handler: async (args) => {
        const available = listThemes()
        if (!args.length) {
          const cur = this.config?.get?.('viewer.theme') ?? 'void-purple'
          return [
            `Tema atual: ${cur}`,
            `Disponíveis: ${available.map((x) => `${x.id} (${x.label})`).join(', ')}`,
          ].join('\n')
        }
        const chosen = normalizeThemeName(args.join('-'))
        const match = available.find((x) => x.id === chosen)
        if (!match) {
          return `Tema "${args.join(' ')}" não encontrado. Opções: ${available.map((x) => x.id).join(', ')}`
        }
        if (this.config?.set) {
          this.config.set('viewer.theme', match.id)
          await this.config.save?.()
        }
        bus.emit(EVENTS.THEME_CHANGED, { theme: match.id })
        return `Tema alterado para ${match.label} (${match.id}).`
      },
    })

    this.registerCommand('language', {
      description: 'Alterna o idioma (/language pt | en)',
      privileged: true,
      handler: async (args) => {
        const next = String(args[0] || '').toLowerCase()
        if (!next) {
          return `Idioma atual: ${this.config?.get?.('viewer.language') ?? 'pt'}. Opções: pt, en`
        }
        if (next !== 'pt' && next !== 'en') {
          return 'Idioma inválido. Use /language pt ou /language en.'
        }
        setLanguage(next)
        if (this.config?.set) {
          this.config.set('viewer.language', next)
          await this.config.save?.()
        }
        return `Idioma alterado para "${next}".`
      },
    })

    this.registerCommand('backup', {
      description: 'Gera backup seguro de configuração e banco (sem credenciais)',
      privileged: true,
      handler: async () => {
        const created = []
        if (typeof this.config?.backup === 'function') {
          const cfgBak = await this.config.backup()
          if (cfgBak) created.push(`config: ${cfgBak}`)
        }
        if (typeof this.db?.backup === 'function') {
          const dbBak = await this.db.backup()
          if (dbBak) created.push(`db: ${dbBak}`)
        } else {
          await this.db?.flush?.()
          created.push('db: sincronizado')
        }
        return created.length
          ? `Backup concluído (credenciais preservadas fora do pacote):\n• ${created.join('\n• ')}`
          : 'Nenhum artefato configurado para backup.'
      },
    })

    this.registerCommand('about', {
      description: 'Informações sobre o projeto e garantias de privacidade',
      privileged: false,
      handler: () =>
        [
          `*${APP_NAME} V2* v${APP_VERSION}`,
          `Diretório: ${ROOT_DIR}`,
          `Princípios: recuperação exclusiva do número conectado, sem envio a terceiros, sem armazenamento silencioso de chaves ou mídia fora de temporários efêmeros.`,
        ].join('\n'),
    })
  }
}
