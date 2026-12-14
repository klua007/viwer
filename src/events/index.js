/**
 * Ponte de eventos para mensagens novas e mídias comuns autorizadas.
 * Não indexa, desempacota nem baixa mídias de visualização única.
 */
import { bus } from '../core/EventBus.js'
import { EVENTS } from '../constants.js'
import { parseMessage } from '../viewer/parser.js'
import { authorizedOrdinaryMedia, saveOrdinaryMedia } from '../viewer/ordinary-media.js'
import { TaskQueue } from '../core/TaskQueue.js'
import { createLogger } from '../logger/index.js'

const log = createLogger('EVENTOS')

export function registerEventBridge({ stats, config }) {
  let activeSock = null
  let handler = null
  let queue = null
  const seen = new Set()

  function detachSocket() {
    if (handler) activeSock?.ev?.off?.('messages.upsert', handler)
    queue?.close()
    activeSock = null
    handler = null
    queue = null
  }

  function attachSocket(sock) {
    activeSock = sock
    const localQueue = new TaskQueue({
      name: 'ordinary-media',
      concurrency: config.get('media.maxConcurrent'),
      maxSize: config.get('media.maxQueueSize'),
      defaultTimeoutMs: config.get('media.downloadTimeoutMs') + 5000,
    })
    queue = localQueue
    handler = ({ messages, type, requestId }) => {
      if (activeSock !== sock || type !== 'notify' || requestId) return
      for (const message of messages ?? []) {
        if (!message?.message || !message.key?.id) continue
        try {
          stats.messageProcessed()
          // Apenas texto direto vai aos plugins/menu; não normalize wrappers de mídia.
          if (typeof message.message.conversation === 'string' || message.message.extendedTextMessage?.text) {
            const parsed = parseMessage(message)
            if (parsed && !parsed.quoted) bus.emit(EVENTS.WA_MESSAGE, parsed)
          }
          if (!config.get('features.ordinaryMedia.enabled') || !config.get('media.saveToDisk')) continue
          const kind = authorizedOrdinaryMedia(message, sock, config.get('features.ordinaryMedia.authorizedChats'))
          if (!kind) continue
          const key = JSON.stringify([message.key.remoteJid, message.key.id])
          if (seen.has(key)) continue
          seen.add(key)
          if (seen.size > 500) seen.delete(seen.values().next().value)
          void localQueue.enqueue(async (signal) => {
            const started = Date.now()
            const result = await saveOrdinaryMedia({ message, sock, config, signal })
            if (!result) return
            stats.mediaRecovered(result.mediaType, Date.now() - started)
            bus.emit(EVENTS.RECOVERY_SAVED, { ...result, id: message.key.id })
            log.info(`mídia comum salva (${result.mediaType}, ${result.sizeBytes} bytes)`)
          }).catch((error) => {
            seen.delete(key)
            stats.error()
            log.warn(`download de mídia comum não concluído: ${error.message}`)
          })
        } catch (error) {
          log.warn(`falha ao processar mensagem: ${error.message}`)
        }
      }
    }
    sock.ev.on('messages.upsert', handler)
  }

  const busHandler = bus.safeOn(EVENTS.CONNECTION_SOCKET, ({ sock }) => {
    detachSocket()
    if (sock) attachSocket(sock)
  })
  return () => {
    detachSocket()
    bus.safeOff(EVENTS.CONNECTION_SOCKET, busHandler)
  }
}
