/**
 * @file src/viewer/sender.js
 * @module viewer/sender
 *
 * Reenvio da mídia recuperada SEM a propriedade View Once.
 *
 * Preservação de metadados:
 * - legenda (`caption`);
 * - mimetype validado;
 * - nome do arquivo sanitizado (documentos, sem path traversal);
 * - duração (`seconds` de áudio/vídeo originais — evita reprocessamento);
 * - thumbnail original (`jpegThumbnail` — evita regeneração e mantém o
 *   preview exato, mesmo sem ffmpeg/sharp no aparelho);
 * - waveform de mensagens de voz;
 * - flag `ptt` (mensagens de voz) e `gifPlayback` (GIFs).
 *
 * A mídia NUNCA é reenviada como View Once: o campo `viewOnce` simplesmente
 * não é incluído no conteúdo de saída.
 */

import path from 'node:path'

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g
const SAFE_MIMETYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:\s*;\s*[a-z0-9_.+-]+=[a-z0-9_.+"-]+)*$/i

/**
 * Sanitiza um nome de arquivo vindo de mensagem externa contra path traversal,
 * caracteres de controle e nomes vazios.
 *
 * @param {unknown} rawName Nome original.
 * @param {string} [fallbackPrefix='viewer'] Prefixo padrão.
 * @returns {string} Nome seguro (apenas basename sanitizado).
 */
export function sanitizeFileName(rawName, fallbackPrefix = 'viewer') {
  const fallback = `${fallbackPrefix}-${Date.now()}.bin`
  if (typeof rawName !== 'string') return fallback
  const cleaned = rawName.replace(CONTROL_CHARS, '').replace(/\\/g, '/').trim()
  if (!cleaned) return fallback
  const base = path.posix.basename(cleaned).replace(/\.\.+/g, '.')
  const safe = base.replace(/[/\\:*?"<>|]/g, '_').replace(/^\.+/, '').trim()
  if (!safe || safe === '.' || safe === '..') return fallback
  return safe.slice(0, 180)
}

/**
 * Valida e normaliza um mimetype.
 * @param {unknown} raw Mimetype bruto.
 * @param {string|undefined} [fallback] Valor padrão se inválido.
 * @returns {string|undefined}
 */
export function validateMimetype(raw, fallback = undefined) {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.replace(CONTROL_CHARS, '').trim()
  if (!trimmed || trimmed.length > 128) return fallback
  return SAFE_MIMETYPE_RE.test(trimmed) ? trimmed : fallback
}

/**
 * Constrói o conteúdo de envio para cada tipo de mídia.
 *
 * @param {object} options Opções.
 * @param {string} options.mediaType Tipo normalizado.
 * @param {object|null} options.mediaMessage Mídia interna original.
 * @param {string} options.filePath Arquivo temporário baixado.
 * @returns {object} Conteúdo para `sock.sendMessage`.
 */
export function buildOutgoingContent({ mediaType, mediaMessage, filePath }) {
  const media = { url: filePath }
  const original = mediaMessage ?? {}
  const mimetype = validateMimetype(original.mimetype)

  switch (mediaType) {
    case 'image':
      return {
        image: media,
        caption: original.caption || undefined,
        mimetype,
        jpegThumbnail: original.jpegThumbnail || undefined,
      }

    case 'video':
    case 'gif':
      return {
        video: media,
        caption: original.caption || undefined,
        mimetype,
        gifPlayback: mediaType === 'gif' ? true : original.gifPlayback || undefined,
        seconds: original.seconds || undefined,
        jpegThumbnail: original.jpegThumbnail || undefined,
      }

    case 'audio':
      return {
        audio: media,
        mimetype: mimetype || 'audio/ogg; codecs=opus',
        ptt: original.ptt === true,
        seconds: original.seconds || undefined,
        waveform: original.waveform || undefined,
      }

    case 'document':
      return {
        document: media,
        caption: original.caption || undefined,
        mimetype: mimetype || 'application/octet-stream',
        fileName: sanitizeFileName(original.fileName),
      }

    case 'sticker':
      return {
        sticker: media,
        mimetype: mimetype || 'image/webp',
      }

    default:
      // Tipos futuros: envio genérico como documento preserva o arquivo.
      return {
        document: media,
        mimetype: mimetype || 'application/octet-stream',
        fileName: sanitizeFileName(original.fileName),
      }
  }
}

/**
 * Envia a mídia recuperada para o destino, com timeout e cancelamento.
 *
 * @param {object} sock Socket Baileys conectado.
 * @param {string} destination JID de destino (chat privado do próprio número).
 * @param {object} content Conteúdo gerado por {@link buildOutgoingContent}.
 * @param {number} timeoutMs Tempo máximo de envio.
 * @param {AbortSignal} [signal] Sinal opcional de cancelamento.
 * @returns {Promise<object>} Mensagem enviada.
 * @throws {Error} Falha, cancelamento ou timeout de envio.
 */
export async function sendMedia(sock, destination, content, timeoutMs, signal) {
  if (signal?.aborted) {
    throw new Error('envio cancelado')
  }
  let timeoutHandle = null
  let onAbort = null
  try {
    const guards = [
      new Promise((_, reject) => {
        timeoutHandle = setTimeout(() => reject(new Error('tempo de envio excedido')), timeoutMs)
        timeoutHandle.unref?.()
      }),
    ]
    if (signal) {
      guards.push(
        new Promise((_, reject) => {
          onAbort = () => reject(new Error('envio cancelado'))
          signal.addEventListener('abort', onAbort, { once: true })
        })
      )
    }
    const sent = await Promise.race([sock.sendMessage(destination, content), ...guards])
    return sent
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}
