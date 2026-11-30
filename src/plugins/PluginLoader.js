/**
 * @file src/plugins/PluginLoader.js
 * @module plugins
 *
 * PLUGIN ENGINE V2
 *
 * Princípios de engenharia e segurança:
 * - Manifesto formal (`name`, `version`, `apiVersion`, `permissions`, `dependencies`)
 * - Permissões explícitas: o plugin só recebe capacidades que declarou
 * - Resolução topológica de dependências declaradas entre plugins
 * - Ciclo de vida completo (`register` → `init` → `start` → `stop` + `healthCheck`)
 * - Isolamento total de falhas (jamais interrompe o Viewer)
 * - Trava contra path traversal e nenhuma auto-instalação remota
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { bus } from '../core/EventBus.js'
import { EVENTS, APP_VERSION } from '../constants.js'
import { createLogger } from '../logger/index.js'
import { registerTheme } from '../terminal/theme.js'

const log = createLogger('PLUGINS')

export const PLUGIN_API_VERSION = 2

export const ALLOWED_PERMISSIONS = Object.freeze([
  'events:read',
  'config:read',
  'logs:read',
  'stats:read',
  'menu:register',
  'theme:register',
  'notifications:emit',
])

const VALID_PLUGIN_NAME = /^[a-z0-9][a-z0-9._-]{1,48}$/i

export class PluginLoader {
  /**
   * @param {object} deps Dependências.
   * @param {import('../config/Config.js').Config} deps.config Configuração.
   * @param {import('../stats/Stats.js').Stats} [deps.stats] Estatísticas.
   * @param {import('../menu/index.js').MenuManager} [deps.menu] Menu.
   * @param {number} [deps.hookTimeoutMs=5000] Timeout de hooks.
   */
  constructor({ config, stats = null, menu = null, hookTimeoutMs = 5000 }) {
    this.config = config
    this.stats = stats
    this.menu = menu
    this.hookTimeoutMs = hookTimeoutMs
    /** @type {Map<string, object>} */
    this.registry = new Map()
    /** @type {{name: string, version: string, permissions: string[], status: string}[]} */
    this.loaded = []
    /** @type {{name: string, error: string}[]} */
    this.failed = []
  }

  /** Carrega, valida, ordena por dependências e inicia todos os plugins locais. */
  async loadAll() {
    this.registry.clear()
    this.loaded = []
    this.failed = []

    if (!this.config.get('plugins.enabled')) {
      log.info('plugins desativados pela configuração')
      return 0
    }

    const dir = path.resolve(this.config.resolvePath(this.config.get('plugins.dir')))
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
      log.info('nenhum plugin encontrado')
      return 0
    }

    const files = fs
      .readdirSync(dir)
      .filter((file) => file.endsWith('.js') && !file.startsWith('.'))
      .sort()

    // 1) Importa e valida manifestos antes de executar ciclos de vida
    const candidates = []
    for (const file of files) {
      const fullPath = path.resolve(dir, file)
      if (!fullPath.startsWith(dir + path.sep)) {
        this.failed.push({ name: file, error: 'caminho fora do diretório autorizado' })
        continue
      }
      const item = await this.#inspectCandidate(fullPath)
      if (item) candidates.push(item)
    }

    // 2) Ordena por dependências declaradas
    const ordered = this.#resolveOrder(candidates)

    // 3) Registra, inicializa e ativa em ordem segura
    for (const item of ordered) {
      await this.#activatePlugin(item)
    }

    log.info(
      this.loaded.length
        ? `${this.loaded.length} plugin(s) carregado(s)`
        : 'nenhum plugin encontrado'
    )
    bus.emit(EVENTS.PLUGINS_LOADED, { count: this.loaded.length, failed: this.failed.length })
    return this.loaded.length
  }

  async #inspectCandidate(filePath) {
    const fallbackName = path.basename(filePath, '.js')
    try {
      const moduleUrl = pathToFileURL(filePath).href
      const mod = await import(`${moduleUrl}?t=${Date.now()}`)
      const plugin = mod?.default

      if (!plugin || typeof plugin.register !== 'function') {
        this.failed.push({ name: fallbackName, error: 'default export sem register(context)' })
        log.warn(`plugin "${fallbackName}" ignorado: precisa exportar default com register(context)`)
        return null
      }

      const name = String(plugin.name ?? fallbackName)
      if (!VALID_PLUGIN_NAME.test(name)) {
        this.failed.push({ name: fallbackName, error: `nome de plugin inválido: ${name}` })
        return null
      }

      const apiVersion = Number(plugin.apiVersion ?? PLUGIN_API_VERSION)
      if (apiVersion > PLUGIN_API_VERSION || apiVersion < 1) {
        this.failed.push({
          name,
          error: `apiVersion incompatível (${apiVersion}, suportado <= ${PLUGIN_API_VERSION})`,
        })
        return null
      }

      const requestedPerms = Array.isArray(plugin.permissions)
        ? plugin.permissions.map(String)
        : ['events:read']
      const invalidPerms = requestedPerms.filter((p) => !ALLOWED_PERMISSIONS.includes(p))
      if (invalidPerms.length > 0) {
        this.failed.push({
          name,
          error: `permissões desconhecidas/negadas: ${invalidPerms.join(', ')}`,
        })
        return null
      }

      const dependencies = Array.isArray(plugin.dependencies)
        ? plugin.dependencies.map(String)
        : []

      return {
        filePath,
        name,
        version: String(plugin.version ?? '1.0.0'),
        description: String(plugin.description ?? ''),
        apiVersion,
        permissions: requestedPerms,
        dependencies,
        plugin,
      }
    } catch (error) {
      this.failed.push({ name: fallbackName, error: error.message })
      log.error(`falha ao carregar plugin "${fallbackName}" (isolada): ${error.message}`)
      return null
    }
  }

  #resolveOrder(candidates) {
    const byName = new Map(candidates.map((c) => [c.name, c]))
    const visited = new Set()
    const visiting = new Set()
    const ordered = []

    const visit = (item) => {
      if (visited.has(item.name)) return
      if (visiting.has(item.name)) {
        throw new Error(`dependência circular detectada em "${item.name}"`)
      }
      visiting.add(item.name)
      for (const dep of item.dependencies) {
        const depItem = byName.get(dep)
        if (!depItem) {
          throw new Error(`dependência ausente "${dep}" exigida por "${item.name}"`)
        }
        visit(depItem)
      }
      visiting.delete(item.name)
      visited.add(item.name)
      ordered.push(item)
    }

    for (const item of candidates) {
      try {
        visit(item)
      } catch (error) {
        this.failed.push({ name: item.name, error: error.message })
        log.error(`plugin "${item.name}" isolado: ${error.message}`)
      }
    }

    return ordered
  }

  #buildScopedContext(item) {
    const perms = new Set(item.permissions)
    const pluginSubscriptions = []
    const pluginLogger = createLogger(`PLUGIN:${item.name}`)

    const ctx = {
      appVersion: APP_VERSION,
      apiVersion: PLUGIN_API_VERSION,
      pluginName: item.name,
      permissions: Object.freeze([...perms]),
      logger: pluginLogger,
    }

    if (perms.has('events:read')) {
      ctx.bus = Object.freeze({
        safeOn: (event, handler) => {
          const wrapped = bus.safeOn(event, handler)
          pluginSubscriptions.push([event, wrapped])
          return wrapped
        },
        safeOnce: (event, handler) => bus.safeOnce(event, handler),
        safeOff: (event, handler) => bus.safeOff(event, handler),
      })
    }

    if (perms.has('config:read')) {
      ctx.config = Object.freeze({ get: (key) => this.config.get(key) })
    }

    if (perms.has('stats:read') && this.stats) {
      ctx.stats = Object.freeze({ snapshot: () => this.stats.snapshot() })
    }

    if (perms.has('menu:register') && this.menu?.registerCommand) {
      ctx.registerCommand = (cmdName, meta) => this.menu.registerCommand(cmdName, meta)
    }

    if (perms.has('theme:register')) {
      ctx.registerTheme = (themeName, themeDef) => registerTheme(themeName, themeDef)
    }

    if (perms.has('notifications:emit')) {
      ctx.notify = (title, message, level = 'info') => {
        bus.emit(EVENTS.NOTIFICATION, { source: item.name, title, message, level })
      }
    }

    return { context: Object.freeze(ctx), subscriptions: pluginSubscriptions }
  }

  async #runHook(target, hookName, arg, label) {
    const fn = target?.[hookName]
    if (typeof fn !== 'function') return undefined
    let timer = null
    try {
      return await Promise.race([
        Promise.resolve().then(() => fn.call(target, arg)),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timeout em ${label}`)), this.hookTimeoutMs)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async #activatePlugin(item) {
    // Garante que todas as dependências continuam ativas
    for (const dep of item.dependencies) {
      const entry = this.registry.get(dep)
      if (!entry || entry.status !== 'active') {
        this.failed.push({ name: item.name, error: `dependência "${dep}" não ativa` })
        return
      }
    }

    const { context, subscriptions } = this.#buildScopedContext(item)
    try {
      await this.#runHook(item.plugin, 'register', context, `${item.name}.register`)
      await this.#runHook(item.plugin, 'init', context, `${item.name}.init`)
      await this.#runHook(item.plugin, 'start', context, `${item.name}.start`)

      const entry = {
        name: item.name,
        version: item.version,
        description: item.description,
        permissions: item.permissions,
        dependencies: item.dependencies,
        status: 'active',
        plugin: item.plugin,
        subscriptions,
      }
      this.registry.set(item.name, entry)
      this.loaded.push({
        name: item.name,
        version: item.version,
        permissions: item.permissions,
        status: 'active',
      })
      log.info(`plugin carregado: ${item.name} v${item.version}`)
    } catch (error) {
      for (const [ev, handler] of subscriptions) bus.safeOff(ev, handler)
      this.failed.push({ name: item.name, error: error.message })
      log.error(`falha ao inicializar plugin "${item.name}" (isolada): ${error.message}`)
    }
  }

  /** Executa diagnóstico de saúde em todos os plugins ativos. */
  async getDiagnostics() {
    const items = []
    for (const entry of this.registry.values()) {
      let health = 'ok'
      if (typeof entry.plugin.healthCheck === 'function') {
        try {
          const res = await this.#runHook(
            entry.plugin,
            'healthCheck',
            undefined,
            `${entry.name}.healthCheck`
          )
          health = res === false ? 'degraded' : String(res?.status ?? 'ok')
        } catch (error) {
          health = `error: ${error.message}`
        }
      }
      items.push({
        name: entry.name,
        version: entry.version,
        status: entry.status,
        health,
        permissions: entry.permissions,
      })
    }
    return { active: items, failed: [...this.failed] }
  }

  /** @returns {{ active: number, failed: number }} */
  getSummary() {
    return { active: this.loaded.length, failed: this.failed.length }
  }

  /** Encerra todos os plugins ativos em ordem reversa e desanexa listeners. */
  async stopAll() {
    const entries = [...this.registry.values()].reverse()
    for (const entry of entries) {
      try {
        await this.#runHook(entry.plugin, 'stop', undefined, `${entry.name}.stop`)
      } catch (error) {
        log.warn(`falha ao encerrar plugin "${entry.name}": ${error.message}`)
      }
      for (const [ev, handler] of entry.subscriptions) {
        bus.safeOff(ev, handler)
      }
      entry.status = 'stopped'
    }
  }
}
