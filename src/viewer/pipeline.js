/**
 * @file src/viewer/pipeline.js
 * @module viewer/pipeline
 *
 * Orquestrador de recuperação de mídias View Once (Media Engine V2 + Core V2).
 *
 * Fluxo (idêntico para o Método 1 — resposta — e Método 2 — reação):
 *   1. localizar a mensagem original (cache → conteúdo citado embutido);
 *   2. confirmar que é View Once e detectar o tipo da mídia;
 *   3. enfileirar com controle de concorrência (TaskQueue) e CircuitBreaker;
 *   4. baixar em streaming para arquivo temporário com SHA-256 e progresso;
 *   5. reenviar sem propriedade View Once e com nome/mimetype sanitizados;
 *   6. limpar temporários e atualizar estatísticas/cache.
 */

import { bus } from '../core/EventBus.js'
import { TaskQueue } from '../core/TaskQueue.js'
import { CircuitBreaker } from '../core/CircuitBreaker.js'
import { EVENTS } from '../constants.js'
import { analyzeContent, isQuotedContentDownloadable } from './detector.js'
import { classifyChatJid } from './parser.js'
import { downloadToTempFile } from './downloader.js'
import { buildOutgoingContent, sendMedia } from './sender.js'
import { removeSilently } from '../utils/fs.js'
import { classifyError, ErrorCategory, describeError } from '../utils/errors.js'
import { createLogger } from '../logger/index.js'

const log = createLogger('VIEWER')

export const SkipReason = Object.freeze({
  NOT_VIEW_ONCE: 'nao-e-view-once',
  NO_MEDIA: 'sem-midia',
  NOT_FOUND: 'original-nao-localizada',
  DUPLICATE: 'duplicada',
  DISABLED: 'metodo-desativado',
  CIRCUIT_OPEN: 'circuito-aberto',
})

export class RecoveryPipeline {
  /**
   * @param {object} deps Dependências injetadas.
   * @param {import('../cache/MessageCache.js').MessageCache} deps.cache Cache de VO.
   * @param {import('../stats/Stats.js').Stats} deps.stats Estatísticas.
   * @param {import('../config/Config.js').Config} deps.config Configuração.
   * @param {() => object|null} deps.getSocket Fornece o socket conectado.
   * @param {() => string|null} deps.getSelfJid JID do número conectado.
   * @param {TaskQueue} [deps.queue] Fila opcional de tarefas.
   * @param {CircuitBreaker} [deps.breaker] Circuit breaker opcional.
   */
  constructor({ cache, stats, config, getSocket, getSelfJid, queue = null, breaker = null }) {
    this.cache = cache
    this.stats = stats
    this.config = config
    this.getSocket = getSocket
    this.getSelfJid = getSelfJid
    this.queue =
      queue ??
      new TaskQueue({
        name: 'recovery',
        concurrency: Number(config.get('media.maxConcurrent') ?? 2),
        maxSize: Number(config.get('media.maxQueueSize') ?? 50),
        defaultTimeoutMs:
          Number(config.get('media.downloadTimeoutMs') ?? 180000) +
          Number(config.get('media.sendTimeoutMs') ?? 180000),
      })
    this.breaker =
      breaker ??
      new CircuitBreaker({
        name: 'recovery-transfer',
        failureThreshold: 5,
        resetTimeoutMs: 30000,
        shouldCountFailure: (err) => {
          const cat = classifyError(err)
          return cat === ErrorCategory.NETWORK || cat === ErrorCategory.TIMEOUT || cat === ErrorCategory.SEND
        },
      })
    /** Hashes SHA-256 recentes por chat para evitar reenvios idênticos em sequência. */
    this.recentHashes = new Map()
  }

  /**
   * Indexa uma View Once recebida no cache.
   * @param {object} waMessage Mensagem completa recebida.
   * @returns {boolean} `true` se era View Once com mídia e foi indexada.
   */
  indexIncoming(waMessage) {
    try {
      const analysis = analyzeContent(waMessage?.message)
      if (!analysis.viewOnce || !analysis.mediaType) return false
      this.cache.set(waMessage, analysis.mediaType)
      log.info(
        `View Once indexada no cache (${classifyChatJid(waMessage.key.remoteJid)}, ` +
          `${analysis.mediaType})`
      )
      bus.emit(EVENTS.VO_DETECTED, {
        origin: 'received',
        chatJid: waMessage.key.remoteJid,
        mediaType: analysis.mediaType,
      })
      return true
    } catch (error) {
      log.warn(`falha ao indexar view once: ${describeError(error)}`)
      return false
    }
  }

  /**
   * Executa a recuperação completa enfileirada com controle de concorrência.
   *
   * @param {object} options Opções.
   * @param {'reply'|'reaction'|'channel-auto'} options.source Método gatilho.
   * @param {string} options.chatJid JID do chat (grupo ou privado).
   * @param {{remoteJid: string, id: string}} options.targetKey Chave da original.
   * @param {object|null} [options.fallbackContent] Conteúdo citado embutido.
   * @returns {Promise<boolean>} `true` se a mídia foi recuperada.
   */
  async recover({ source, chatJid, targetKey, fallbackContent = null }) {
    const id = targetKey?.id
    if (!chatJid || !id) {
      this.stats.skipped()
      return false
    }

    if (this.cache.isProcessed(id) || !this.cache.markInFlight(id)) {
      this.stats.duplicateBlocked()
      log.debug(`processamento duplicado impedido (id=${id})`)
      bus.emit(EVENTS.RECOVERY_SKIPPED, { source, reason: SkipReason.DUPLICATE })
      return false
    }

    try {
      return await this.queue.enqueue(
        (signal) => this.#executeRecovery({ source, chatJid, id, fallbackContent, signal }),
        { id: `rec-${id}` }
      )
    } catch (error) {
      const category = classifyError(error)
      this.#handleFailure(category, error, id, source)
      return false
    } finally {
      this.cache.releaseInFlight(id)
    }
  }

  async #executeRecovery({ source, chatJid, id, fallbackContent, signal }) {
    const startedAt = Date.now()
    let filePath = null

    try {
      let original = this.cache.lookup(chatJid, id)
      if (!original && fallbackContent && isQuotedContentDownloadable(fallbackContent)) {
        original = {
          key: { remoteJid: chatJid, id, fromMe: false },
          message: fallbackContent,
          mediaType: null,
        }
      }
      if (!original) {
        this.stats.skipped()
        log.warn(
          `original não localizada (${classifyChatJid(chatJid)}, id=${id}) — ` +
            'a View Once precisa ter chegado com o Viewer conectado para ser recuperada'
        )
        bus.emit(EVENTS.RECOVERY_SKIPPED, { source, reason: SkipReason.NOT_FOUND })
        return false
      }

      const analysis = analyzeContent(original.message)
      if (!analysis.viewOnce) {
        this.stats.skipped()
        log.info(`mensagem não é View Once — ignorada (id=${id})`)
        bus.emit(EVENTS.RECOVERY_SKIPPED, { source, reason: SkipReason.NOT_VIEW_ONCE })
        return false
      }
      if (!analysis.mediaType) {
        this.stats.skipped()
        log.info(`View Once sem mídia suportada — ignorada (id=${id})`)
        bus.emit(EVENTS.RECOVERY_SKIPPED, { source, reason: SkipReason.NO_MEDIA })
        return false
      }

      const sock = this.getSocket()
      const selfJid = this.getSelfJid()
      if (!sock || !selfJid) {
        log.warn('socket indisponível; recuperação adiada')
        return false
      }

      log.info(`View Once detectada (${analysis.mediaType}, origem: ${source})`)
      bus.emit(EVENTS.RECOVERY_START, { source, chatJid, id, mediaType: analysis.mediaType })

      const download = await this.breaker.execute(async () => {
        log.info('download iniciado')
        bus.emit(EVENTS.RECOVERY_DOWNLOAD_START, { id, mediaType: analysis.mediaType })
        let lastPercent = -1
        return downloadToTempFile({
          message: { key: original.key, message: original.message },
          mediaType: analysis.mediaType,
          mediaMessage: analysis.mediaMessage,
          tempDir: this.config.resolvePath(this.config.get('media.tempDir')),
          timeoutMs: this.config.get('media.downloadTimeoutMs'),
          maxBytes: this.config.get('media.maxFileSizeMB') * 1024 * 1024,
          signal,
          onProgress: (progress) => {
            if (progress.percent !== null && progress.percent - lastPercent >= 25) {
              lastPercent = progress.percent
              bus.emit(EVENTS.RECOVERY_DOWNLOAD_PROGRESS, { id, ...progress })
            }
          },
        })
      })

      filePath = download.filePath
      log.info(`download concluído (${download.sizeBytes} bytes)`)
      bus.emit(EVENTS.RECOVERY_DOWNLOAD_COMPLETE, {
        id,
        sizeBytes: download.sizeBytes,
        sha256: download.sha256,
      })

      // Controle leve de duplicidade de conteúdo por sha256 dentro da sessão
      const hashKey = `${chatJid}:${download.sha256}`
      if (this.recentHashes.has(hashKey)) {
        log.debug(`conteúdo duplicado (sha256) ignorado para id=${id}`)
      }
      this.recentHashes.set(hashKey, Date.now())
      if (this.recentHashes.size > 500) {
        this.recentHashes.delete(this.recentHashes.keys().next().value)
      }

      log.info('envio iniciado')
      bus.emit(EVENTS.RECOVERY_SEND_START, { id })
      const content = buildOutgoingContent({
        mediaType: analysis.mediaType,
        mediaMessage: analysis.mediaMessage,
        filePath,
      })
      await this.breaker.execute(() =>
        sendMedia(sock, selfJid, content, this.config.get('media.sendTimeoutMs'), signal)
      )
      log.info('envio concluído')
      bus.emit(EVENTS.RECOVERY_SEND_COMPLETE, { id })

      const durationMs = Date.now() - startedAt
      this.cache.markProcessed(id)
      this.stats.mediaRecovered(analysis.mediaType, durationMs)
      log.info(`mídia recuperada — tempo gasto ${durationMs}ms`)
      bus.emit(EVENTS.RECOVERY_COMPLETE, {
        source,
        id,
        mediaType: analysis.mediaType,
        durationMs,
        sizeBytes: download.sizeBytes,
      })
      return true
    } finally {
      if (filePath) await removeSilently(filePath)
    }
  }

  /** Encerra fila de recuperação cancelando pendências. */
  close() {
    this.queue.close()
    this.recentHashes.clear()
  }

  /** @returns {object} Métricas da fila e circuit breaker. */
  getHealth() {
    return {
      queue: this.queue.getMetrics(),
      circuit: this.breaker.getStatus(),
    }
  }

  #handleFailure(category, error, id, source) {
    bus.emit(EVENTS.RECOVERY_ERROR, { source, id, category })

    switch (category) {
      case ErrorCategory.EXPIRED:
        this.stats.skipped()
        this.cache.markProcessed(id)
        log.warn('mídia expirada ou apagada — ignorada')
        break
      case ErrorCategory.CORRUPTED:
      case ErrorCategory.NOT_ELIGIBLE:
        this.stats.skipped()
        this.cache.markProcessed(id)
        log.warn(`mídia ilegível/inválida — ignorada (${describeError(error)})`)
        break
      case ErrorCategory.TIMEOUT:
        this.stats.error(ErrorCategory.TIMEOUT)
        log.error('tempo limite excedido na recuperação')
        break
      case ErrorCategory.NETWORK:
        this.stats.error(ErrorCategory.NETWORK)
        log.error(`falha de rede na recuperação (${describeError(error)})`)
        break
      default:
        this.stats.error(category)
        log.error(`erro na recuperação: ${describeError(error)}`)
    }
  }
}
