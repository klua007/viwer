/**
 * @file src/viewer/pipeline.js
 * @module viewer/pipeline
 *
 * Orquestrador de recuperação de mídias View Once (Media Engine V2 + Core V2).
 *
 * Etapas auditáveis (sem falsos sucessos):
 *   1. localizar a mensagem original (cache → conteúdo citado embutido);
 *   2. confirmar elegibilidade e identificar o tipo de mídia;
 *   3. enfileirar com controle de concorrência (TaskQueue), deduplicação e retry controlado;
 *   4. baixar em streaming para arquivo temporário com SHA-256 e progresso;
 *   5. validar tamanho (> 0 bytes, não truncado) e integridade do arquivo baixado;
 *   6. gravar no armazenamento persistente (`media.saveDir`) com verificação pós-escrita
 *      (existência real, tamanho e SHA-256) quando `media.saveToDisk` estiver ativo;
 *   7. reenviar no WhatsApp sem a propriedade View Once;
 *   8. limpar temporários e atualizar estatísticas/métricas reais.
 */

import fs from 'node:fs'
import path from 'node:path'
import { bus } from '../core/EventBus.js'
import { TaskQueue } from '../core/TaskQueue.js'
import { CircuitBreaker } from '../core/CircuitBreaker.js'
import { EVENTS, ROOT_DIR } from '../constants.js'
import { analyzeContent, isQuotedContentDownloadable } from './detector.js'
import { classifyChatJid } from './parser.js'
import { downloadToTempFile } from './downloader.js'
import { buildOutgoingContent, sendMedia } from './sender.js'
import { saveMediaFile, resolveStoragePath } from './storage.js'
import { diskSpace, removeSilently } from '../utils/fs.js'
import {
  classifyError,
  ErrorCategory,
  describeError,
  isRetryableMediaError,
} from '../utils/errors.js'
import { createLogger } from '../logger/index.js'
import { sleep } from '../utils/time.js'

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
   * @param {Function} [deps.downloadFn] Função injetável de download (testes).
   * @param {Function} [deps.sendFn] Função injetável de envio (testes).
   */
  constructor({
    cache,
    stats,
    config,
    getSocket,
    getSelfJid,
    queue = null,
    breaker = null,
    downloadFn = null,
    sendFn = null,
  }) {
    this.cache = cache
    this.stats = stats
    this.config = config
    this.getSocket = getSocket
    this.getSelfJid = getSelfJid
    this.downloadFn = downloadFn
    this.sendFn = sendFn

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
          // Erros locais de armazenamento/permissão não devem abrir circuito de rede
          return cat === ErrorCategory.NETWORK || cat === ErrorCategory.TIMEOUT || cat === ErrorCategory.SEND
        },
      })

    /** Hashes SHA-256 recentes por chat para evitar duplicidade idêntica em sequência. */
    this.recentHashes = new Map()

    /** Métricas operacionais reais exibidas no Dashboard e `/storage`. */
    this.metrics = {
      activeDownloads: 0,
      completedDownloads: 0,
      failedDownloads: 0,
      lastError: null,
      lastSavedFile: null,
      storageState: 'OK',
      storageError: null,
      freeBytes: null,
    }
  }

  /**
   * Indexa uma View Once recebida no cache.
   * @param {object} waMessage Mensagem completa recebida.
   * @returns {string|false} Tipo de mídia detectado ou `false`.
   */
  indexIncoming(waMessage) {
    try {
      const analysis = analyzeContent(waMessage?.message)
      if (!analysis.viewOnce || !analysis.mediaType) return false
      this.cache.set(waMessage, analysis.mediaType)
      log.info(
        `View Once indexada no cache (${classifyChatJid(waMessage.key.remoteJid)}, ` +
          `tipo=${analysis.mediaType})`
      )
      bus.emit(EVENTS.VO_DETECTED, {
        origin: 'received',
        chatJid: waMessage.key.remoteJid,
        mediaType: analysis.mediaType,
      })
      return analysis.mediaType
    } catch (error) {
      log.warn(`falha ao indexar view once: ${describeError(error)}`)
      return false
    }
  }

  /** Atualiza métricas de estado do armazenamento a partir de `diagnoseStorage`. */
  applyStorageDiagnostic(diag) {
    if (!diag) return
    this.metrics.storageState = diag.state ?? (diag.ok ? 'OK' : 'ERROR')
    this.metrics.storageError = diag.error ?? null
    if (diag.freeBytes != null) this.metrics.freeBytes = diag.freeBytes
  }

  /** Retorna métricas reais de downloads e armazenamento para Dashboard/Menu. */
  getStorageMetrics() {
    const rawSaveDir = this.config.get('media.saveDir') || 'media/saved'
    let resolvedSaveDir = rawSaveDir
    try {
      resolvedSaveDir = resolveStoragePath(rawSaveDir, ROOT_DIR)
    } catch {
      /* mantém valor bruto para exibição de diagnóstico */
    }
    return {
      ...this.metrics,
      saveToDisk: this.config.get('media.saveToDisk') !== false,
      saveDir: resolvedSaveDir,
    }
  }

  /**
   * Executa a recuperação completa enfileirada com controle de concorrência.
   *
   * @param {object} options Opções.
   * @param {'reply'|'reaction'|'channel-auto'|'auto'} options.source Método gatilho.
   * @param {string} options.chatJid JID do chat (grupo ou privado).
   * @param {{remoteJid: string, id: string}} options.targetKey Chave da original.
   * @param {object|null} [options.fallbackContent] Conteúdo citado embutido.
   * @returns {Promise<boolean>} `true` somente quando todas as etapas confirmam sucesso real.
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
    let tempFilePath = null

    try {
      log.info(`processamento iniciado (origem=${source}, chat=${classifyChatJid(chatJid)}, id=${id})`)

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

      log.info(`tipo de mídia identificado: ${analysis.mediaType} (id=${id})`)

      const sock = this.getSocket()
      const selfJid = this.getSelfJid()
      const saveToDisk = this.config.get('media.saveToDisk') !== false
      if (!saveToDisk && (!sock || !selfJid)) {
        log.warn('socket indisponível e saveToDisk desativado; recuperação adiada')
        return false
      }

      bus.emit(EVENTS.RECOVERY_START, { source, chatJid, id, mediaType: analysis.mediaType })

      // ── Etapa 1: Download com retry controlado ────────────────────────────
      const download = await this.#downloadWithRetry({
        message: { key: original.key, message: original.message },
        mediaType: analysis.mediaType,
        mediaMessage: analysis.mediaMessage,
        id,
        signal,
      })

      tempFilePath = download.filePath
      log.info(
        `download concluído e validado (${download.sizeBytes} bytes, sha256=${download.sha256.slice(0, 12)}, id=${id})`
      )
      bus.emit(EVENTS.RECOVERY_DOWNLOAD_COMPLETE, {
        id,
        sizeBytes: download.sizeBytes,
        sha256: download.sha256,
      })

      // ── Etapa 2: Escrita persistente segura no armazenamento ──────────────
      let savedRecord = null
      if (saveToDisk) {
        const rawSaveDir = this.config.get('media.saveDir') || 'media/saved'
        const targetDir = this.config.resolvePath
          ? this.config.resolvePath(rawSaveDir)
          : resolveStoragePath(rawSaveDir, ROOT_DIR)

        log.info(`escrita no armazenamento iniciada (destino=${targetDir}, id=${id})`)
        try {
          savedRecord = await saveMediaFile({
            sourcePath: tempFilePath,
            targetDir,
            mediaType: analysis.mediaType,
            mediaMessage: analysis.mediaMessage,
            id,
            organizeByType: this.config.get('media.organizeByType') !== false,
            expectedSha256: download.sha256,
            minFreeSpaceMB: Number(this.config.get('media.minFreeSpaceMB') ?? 25),
          })

          // Confirmação explícita pós-escrita no disco
          if (!fs.existsSync(savedRecord.filePath)) {
            throw new Error('confirmação falhou: arquivo não encontrado após gravação')
          }

          this.metrics.storageState = 'OK'
          this.metrics.storageError = null
          this.metrics.lastSavedFile = {
            name: path.basename(savedRecord.filePath),
            path: savedRecord.filePath,
            sizeBytes: savedRecord.sizeBytes,
            sha256: savedRecord.sha256,
            at: new Date().toISOString(),
          }
          void diskSpace(path.dirname(savedRecord.filePath))
            .then((sp) => {
              if (sp?.free != null) this.metrics.freeBytes = sp.free
            })
            .catch(() => {})

          log.info(
            `arquivo confirmado no armazenamento: ${savedRecord.filePath} (${savedRecord.sizeBytes} bytes)`
          )
          bus.emit(EVENTS.RECOVERY_SAVED, {
            id,
            mediaType: analysis.mediaType,
            filePath: savedRecord.filePath,
            sizeBytes: savedRecord.sizeBytes,
            sha256: savedRecord.sha256,
          })
        } catch (storageErr) {
          const cat = classifyError(storageErr)
          this.metrics.storageState =
            cat === ErrorCategory.PERMISSION
              ? 'PERMISSION_DENIED'
              : cat === ErrorCategory.NO_SPACE
                ? 'NO_SPACE'
                : 'ERROR'
          this.metrics.storageError = storageErr.message
          throw storageErr
        }
      }

      // ── Etapa 3: Reenvio no WhatsApp (se socket conectado) ─────────────────
      if (sock && selfJid) {
        const hashKey = `${chatJid}:${download.sha256}`
        this.recentHashes.set(hashKey, Date.now())
        if (this.recentHashes.size > 500) {
          this.recentHashes.delete(this.recentHashes.keys().next().value)
        }

        log.info(`envio iniciado para chat próprio (id=${id})`)
        bus.emit(EVENTS.RECOVERY_SEND_START, { id })
        const content = buildOutgoingContent({
          mediaType: analysis.mediaType,
          mediaMessage: analysis.mediaMessage,
          filePath: savedRecord ? savedRecord.filePath : tempFilePath,
        })
        const sendTimeoutMs = Number(this.config.get('media.sendTimeoutMs') ?? 180000)
        if (this.sendFn) {
          await this.sendFn(sock, selfJid, content, sendTimeoutMs, signal)
        } else {
          await this.breaker.execute(() => sendMedia(sock, selfJid, content, sendTimeoutMs, signal))
        }
        log.info(`envio concluído (id=${id})`)
        bus.emit(EVENTS.RECOVERY_SEND_COMPLETE, { id })
      } else {
        log.warn(`socket desconectado no momento do reenvio; arquivo salvo com segurança no disco (id=${id})`)
      }

      const durationMs = Date.now() - startedAt
      this.metrics.completedDownloads += 1
      this.cache.markProcessed(id)
      this.stats.mediaRecovered(analysis.mediaType, durationMs)
      log.info(
        `resultado final: sucesso (${analysis.mediaType}, ${download.sizeBytes} bytes, ${durationMs}ms)`
      )
      bus.emit(EVENTS.RECOVERY_COMPLETE, {
        source,
        id,
        mediaType: analysis.mediaType,
        durationMs,
        sizeBytes: download.sizeBytes,
        savedPath: savedRecord?.filePath ?? null,
      })
      return true
    } finally {
      if (tempFilePath) await removeSilently(tempFilePath)
    }
  }

  async #downloadWithRetry({ message, mediaType, mediaMessage, id, signal }) {
    const maxRetries = Math.max(0, Math.min(5, Number(this.config.get('media.maxRetries') ?? 2)))
    const retryDelayMs = Math.max(200, Number(this.config.get('media.retryDelayMs') ?? 1500))
    const tempDir = this.config.resolvePath
      ? this.config.resolvePath(this.config.get('media.tempDir') || 'tmp')
      : resolveStoragePath(this.config.get('media.tempDir') || 'tmp', ROOT_DIR)

    this.metrics.activeDownloads += 1
    try {
      let attempt = 0
      while (true) {
        attempt += 1
        try {
          return await this.breaker.execute(async () => {
            log.info(`download iniciado (tentativa ${attempt}/${maxRetries + 1}, id=${id})`)
            bus.emit(EVENTS.RECOVERY_DOWNLOAD_START, { id, mediaType, attempt })
            let lastPercent = -1
            return downloadToTempFile({
              message,
              mediaType,
              mediaMessage,
              tempDir,
              timeoutMs: Number(this.config.get('media.downloadTimeoutMs') ?? 180000),
              maxBytes: Number(this.config.get('media.maxFileSizeMB') ?? 200) * 1024 * 1024,
              minFreeSpaceMB: Number(this.config.get('media.minFreeSpaceMB') ?? 25),
              downloadFn: this.downloadFn,
              signal,
              onProgress: (progress) => {
                if (progress.percent !== null && progress.percent - lastPercent >= 25) {
                  lastPercent = progress.percent
                  log.debug(`progresso do download: ${progress.percent}% (${progress.bytes} bytes, id=${id})`)
                  bus.emit(EVENTS.RECOVERY_DOWNLOAD_PROGRESS, { id, ...progress })
                }
              },
            })
          })
        } catch (error) {
          if (signal?.aborted || attempt > maxRetries || !isRetryableMediaError(error)) {
            throw error
          }
          log.warn(
            `falha temporária no download (tentativa ${attempt}/${maxRetries + 1}): ${describeError(error)} — novo retry em ${retryDelayMs}ms`
          )
          await sleep(retryDelayMs * attempt)
        }
      }
    } finally {
      this.metrics.activeDownloads = Math.max(0, this.metrics.activeDownloads - 1)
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
      storage: this.getStorageMetrics(),
    }
  }

  #handleFailure(category, error, id, source) {
    this.metrics.failedDownloads += 1
    this.metrics.lastError = describeError(error)
    bus.emit(EVENTS.RECOVERY_ERROR, { source, id, category, message: error?.message })

    switch (category) {
      case ErrorCategory.EXPIRED:
        this.stats.skipped()
        this.cache.markProcessed(id)
        log.warn(`mídia expirada ou apagada — ignorada (id=${id})`)
        break
      case ErrorCategory.CORRUPTED:
      case ErrorCategory.NOT_ELIGIBLE:
        this.stats.skipped()
        this.cache.markProcessed(id)
        log.warn(`mídia ilegível/inválida — ignorada (${describeError(error)}, id=${id})`)
        break
      case ErrorCategory.PERMISSION:
        this.stats.error(ErrorCategory.PERMISSION)
        log.error(`falha de permissão ao armazenar mídia: ${describeError(error)}`)
        break
      case ErrorCategory.NO_SPACE:
        this.stats.error(ErrorCategory.NO_SPACE)
        log.error(`sem espaço disponível para armazenar mídia: ${describeError(error)}`)
        break
      case ErrorCategory.STORAGE:
        this.stats.error(ErrorCategory.STORAGE)
        log.error(`erro de armazenamento: ${describeError(error)}`)
        break
      case ErrorCategory.TIMEOUT:
        this.stats.error(ErrorCategory.TIMEOUT)
        log.error(`tempo limite excedido na recuperação (${describeError(error)}, id=${id})`)
        break
      case ErrorCategory.NETWORK:
        this.stats.error(ErrorCategory.NETWORK)
        log.error(`falha de rede na recuperação (${describeError(error)}, id=${id})`)
        break
      default:
        this.stats.error(category)
        log.error(`erro na recuperação (${describeError(error)}, id=${id})`)
    }
  }
}
