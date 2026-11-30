/**
 * @file src/viewer/downloader.js
 * @module viewer/downloader
 *
 * Download de mídias View Once para arquivo temporário (Media Engine V2).
 *
 * Decisões de projeto:
 * - streaming direto para disco (nunca carrega a mídia inteira em memória);
 * - limite de tamanho, timeout e cancelamento via AbortSignal;
 * - validação de mimetype e sanitização de extensão/nome;
 * - cálculo de integridade SHA-256 em streaming + rejeição de arquivo vazio;
 * - indicadores opcionais de progresso;
 * - arquivo temporário é removido em qualquer falha.
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { api } from '../lib/baileys.js'
import { createTempFile, removeSilently } from '../utils/fs.js'
import { ViewerError, ErrorCategory } from '../utils/errors.js'
import { createLogger } from '../logger/index.js'
import { sanitizeFileName, validateMimetype } from './sender.js'

const log = createLogger('DOWNLOAD')

/** Extensões por tipo de mídia (padrão quando o mimetype não esclarece). */
const DEFAULT_EXT = {
  image: '.jpg',
  video: '.mp4',
  gif: '.mp4',
  audio: '.ogg',
  document: '.bin',
  sticker: '.webp',
}

/** Subtipos de mimetype conhecidos → extensão. */
const EXT_BY_SUBTYPE = {
  jpeg: '.jpg',
  jpg: '.jpg',
  png: '.png',
  webp: '.webp',
  gif: '.gif',
  mp4: '.mp4',
  '3gpp': '.3gp',
  ogg: '.ogg',
  mpeg: '.mp3',
  mp3: '.mp3',
  aac: '.aac',
  m4a: '.m4a',
  wav: '.wav',
  pdf: '.pdf',
  zip: '.zip',
}

/**
 * Determina a extensão do arquivo de destino de forma segura.
 * Prioriza a extensão sanitizada do nome original (documentos) e depois o mimetype.
 *
 * @param {string} mediaType Tipo normalizado.
 * @param {object|null} mediaMessage Mídia interna.
 * @returns {string} Extensão segura com ponto.
 */
export function resolveExtension(mediaType, mediaMessage) {
  const fileName = mediaMessage?.fileName
  if (typeof fileName === 'string' && fileName.includes('.')) {
    const safeName = sanitizeFileName(fileName)
    const ext = path.extname(safeName).toLowerCase()
    if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext
  }
  const mimetype = validateMimetype(mediaMessage?.mimetype, '') ?? ''
  const subtype = mimetype.split('/')[1]?.split(';')[0]?.toLowerCase()
  if (subtype && EXT_BY_SUBTYPE[subtype]) return EXT_BY_SUBTYPE[subtype]
  return DEFAULT_EXT[mediaType] ?? '.bin'
}

/**
 * Baixa a mídia de uma mensagem para um arquivo temporário em streaming.
 *
 * @param {object} options Opções.
 * @param {object} options.message WAMessage completa (key + message).
 * @param {string} options.mediaType Tipo normalizado.
 * @param {object|null} options.mediaMessage Mídia interna (metadados).
 * @param {string} options.tempDir Diretório temporário.
 * @param {number} options.timeoutMs Tempo máximo de download.
 * @param {number} options.maxBytes Tamanho máximo aceito.
 * @param {AbortSignal} [options.signal] Sinal opcional para cancelamento.
 * @param {(progress: { bytes: number, totalBytes: number|null, percent: number|null }) => void} [options.onProgress]
 * @returns {Promise<{filePath: string, sizeBytes: number, sha256: string}>}
 * @throws {ViewerError} Categoria `expired|corrupted|network|timeout|unknown`.
 */
export async function downloadToTempFile({
  message,
  mediaType,
  mediaMessage,
  tempDir,
  timeoutMs,
  maxBytes,
  signal,
  onProgress,
}) {
  if (signal?.aborted) {
    throw new ViewerError(ErrorCategory.TIMEOUT, 'download cancelado antes de iniciar')
  }

  const { downloadMediaMessage } = api()
  const filePath = await createTempFile(
    tempDir,
    'viewer',
    resolveExtension(mediaType, mediaMessage)
  )
  const writeStream = fs.createWriteStream(filePath, { mode: 0o600 })
  const hash = crypto.createHash('sha256')
  const expectedBytes = Number(mediaMessage?.fileLength) > 0 ? Number(mediaMessage.fileLength) : null

  let timeoutHandle = null
  let sizeBytes = 0
  let sourceStream = null
  let onAbort = null

  try {
    sourceStream = await downloadMediaMessage(message, 'stream', {})

    const guards = [
      new Promise((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(new ViewerError(ErrorCategory.TIMEOUT, 'tempo de download excedido'))
          sourceStream?.destroy?.()
          writeStream.destroy()
        }, timeoutMs)
        timeoutHandle.unref?.()
      }),
    ]

    if (signal) {
      guards.push(
        new Promise((_, reject) => {
          onAbort = () => {
            reject(new ViewerError(ErrorCategory.TIMEOUT, 'download cancelado'))
            sourceStream?.destroy?.()
            writeStream.destroy()
          }
          signal.addEventListener('abort', onAbort, { once: true })
        })
      )
    }

    const transfer = pipeline(
      sourceStream,
      async function* enforceLimitAndHash(source) {
        for await (const chunk of source) {
          sizeBytes += chunk.length
          if (sizeBytes > maxBytes) {
            throw new ViewerError(ErrorCategory.CORRUPTED, 'mídia acima do limite configurado')
          }
          hash.update(chunk)
          if (onProgress) {
            const percent = expectedBytes
              ? Math.min(100, Math.round((sizeBytes / expectedBytes) * 100))
              : null
            onProgress({ bytes: sizeBytes, totalBytes: expectedBytes, percent })
          }
          yield chunk
        }
      },
      writeStream
    )

    await Promise.race([transfer, ...guards])

    const stats = await fs.promises.stat(filePath)
    if (stats.size === 0) {
      throw new ViewerError(ErrorCategory.CORRUPTED, 'download interrompido (arquivo vazio)')
    }
    const sha256 = hash.digest('hex')
    log.debug(`download gravado em arquivo temporário (${stats.size} bytes)`)
    return { filePath, sizeBytes: stats.size, sha256 }
  } catch (error) {
    await removeSilently(filePath)
    throw error
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    sourceStream?.destroy?.()
  }
}
