/**
 * Downloads explícitos de mídia comum. Nenhum wrapper protegido é aberto.
 * A lista de chats exige consentimento prévio de seus participantes.
 */
import { chmod } from 'node:fs/promises'
import { downloadToTempFile } from './downloader.js'
import { saveMediaFile } from './storage.js'
import { removeSilently } from '../utils/fs.js'
import { api } from '../lib/baileys.js'

const privateJid = (jid) => typeof jid === 'string' && /^[0-9]+(?::[0-9]+)?@(?:s\.whatsapp\.net|lid)$/.test(jid)
const normalize = (jid) => privateJid(jid) ? jid.replace(/:[0-9]+@/, '@') : null

/** Somente conteúdo direto, não temporário nem protegido. */
export function ordinaryMedia(message) {
  const content = message?.message
  if (!content || typeof content !== 'object' || Array.isArray(content)) return null
  const keys = Object.keys(content).filter((key) => content[key] != null)
  const types = keys.filter((key) => key === 'imageMessage' || key === 'videoMessage')
  if (types.length !== 1 || keys.some((key) => key !== types[0] && key !== 'messageContextInfo')) return null
  const mediaMessage = content[types[0]]
  if (!mediaMessage || typeof mediaMessage !== 'object' || Array.isArray(mediaMessage)) return null
  if (mediaMessage.viewOnce || mediaMessage.contextInfo?.expiration || content.messageContextInfo?.ephemeralSettingTimestamp) return null
  return { mediaType: types[0] === 'imageMessage' ? 'image' : 'video', mediaMessage }
}

/** Aceita a própria conversa ou chats privados consentidos e cadastrados. */
export function authorizedOrdinaryMedia(message, sock, authorizedChats = []) {
  const jid = normalize(message?.key?.remoteJid)
  if (!jid || typeof message?.key?.id !== 'string' || !message.key.id) return null
  const self = [sock?.user?.id, sock?.user?.lid].map(normalize).filter(Boolean)
  const own = message.key.fromMe === true && self.includes(jid)
  const allowed = Array.isArray(authorizedChats) && authorizedChats.some((entry) => normalize(entry) === jid)
  if (!own && !allowed) return null
  return ordinaryMedia(message)
}

const quietLogger = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
  child() { return this },
}

/** Limita também a espera pela obtenção inicial do stream. */
async function openStream(download, message, type, options, context, signal) {
  signal?.throwIfAborted()
  let cancel
  const opening = Promise.resolve().then(() => download(message, type, options, context))
  const cancellation = new Promise((_, reject) => {
    cancel = () => reject(signal.reason || new Error('download cancelado'))
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
  })
  try {
    return await Promise.race([opening, cancellation])
  } catch (error) {
    if (signal?.aborted) void opening.then((stream) => stream?.destroy?.(), () => {})
    throw error
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

export async function saveOrdinaryMedia({ message, sock, config, signal, download = null }) {
  const kind = authorizedOrdinaryMedia(message, sock, config.get('features.ordinaryMedia.authorizedChats'))
  if (!kind || !config.get('features.ordinaryMedia.enabled') || !config.get('media.saveToDisk')) return null
  const timeoutMs = config.get('media.downloadTimeoutMs')
  const effectiveSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
  const fn = download ?? api().downloadMediaMessage
  const context = { logger: quietLogger }
  if (typeof sock.updateMediaMessage === 'function') {
    context.reuploadRequest = (original) => {
      if (!authorizedOrdinaryMedia(original, sock, config.get('features.ordinaryMedia.authorizedChats'))) {
        throw new Error('reenvio não autorizado')
      }
      effectiveSignal.throwIfAborted()
      return sock.updateMediaMessage(original)
    }
  }
  let temp
  try {
    temp = await downloadToTempFile({
      message, ...kind,
      tempDir: config.resolvePath(config.get('media.tempDir')),
      maxBytes: config.get('media.maxFileSizeMB') * 1024 * 1024,
      minFreeSpaceMB: config.get('media.minFreeSpaceMB'),
      timeoutMs, signal: effectiveSignal, strictLength: true,
      downloadFn: (m, type, options) => openStream(fn, m, type, options, context, effectiveSignal),
    })
    effectiveSignal.throwIfAborted()
    const saved = await saveMediaFile({
      sourcePath: temp.filePath,
      targetDir: config.resolvePath(config.get('media.saveDir')),
      ...kind, id: message.key.id,
      organizeByType: config.get('media.organizeByType'),
      expectedSha256: temp.sha256,
      minFreeSpaceMB: config.get('media.minFreeSpaceMB'),
    })
    if (process.platform !== 'win32') await chmod(saved.filePath, 0o600).catch(() => {})
    return { ...saved, mediaType: kind.mediaType }
  } finally {
    if (temp?.filePath) await removeSilently(temp.filePath)
  }
}
