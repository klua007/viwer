/**
 * @file src/viewer/downloader.js
 * @module viewer/downloader
 *
 * Download de mídias View Once para arquivo temporário (Media Engine V2).
 *
 * Garantias:
 * - streaming direto para disco (nunca carrega a mídia inteira em memória);
 * - validação prévia de diretório temporário e espaço livre;
 * - tratamento seguro de eventos 'error' no WriteStream (evita crash do processo);
 * - limite de tamanho, timeout, cancelamento via AbortSignal e fechamento determinístico de streams;
 * - validação pós-escrita: arquivo existente, tamanho > 0, integridade SHA-256 e detecção de stream truncado;
 * - remoção garantida do arquivo temporário em qualquer falha.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { api } from '../lib/baileys.js'
import { createTempFile, diskSpace, ensureDir, removeSilently } from '../utils/fs.js'
import { ViewerError, ErrorCategory, classifyError } from '../utils/errors.js'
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
  heic: '.heic',
  heif: '.heif',
  avif: '.avif',
  mp4: '.mp4',
  webm: '.webm',
  '3gpp': '.3gp',
  ogg: '.ogg',
  opus: '.opus',
  mpeg: '.mp3',
  mp3: '.mp3',
  aac: '.aac',
  mp4a: '.m4a',
  'x-m4a': '.m4a',
  m4a: '.m4a',
  wav: '.wav',
  pdf: '.pdf',
  zip: '.zip',
  plain: '.txt',
  json: '.json',
  csv: '.csv',
  'vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
}

/** Converte `fileLength` (number | string | Long) para número positivo ou `null`. */
export function parseExpectedBytes(rawLength) {
  if (rawLength == null) return null
  const num =
    typeof rawLength === 'object' && typeof rawLength.toNumber === 'function'
      ? rawLength.toNumber()
      : Number(rawLength?.toString?.() ?? rawLength)
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : null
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
  const subtype = mimetype.split('/')[1]?.split(';')[0]?.trim()?.toLowerCase()
  if (subtype && EXT_BY_SUBTYPE[subtype]) return EXT_BY_SUBTYPE[subtype]
  return DEFAULT_EXT[mediaType] ?? '.bin'
}

function closeWriteStreamSafely(ws) {
  return new Promise((resolve) => {
    if (!ws || ws.closed || ws.destroyed) {
      resolve()
      return
    }
    const done = () => resolve()
    ws.once('close', done)
    ws.once('error', done)
    try {
      ws.destroy()
    } catch {
      resolve()
    }
  })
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
 * @param {number} [options.minFreeSpaceMB=25] Espaço livre mínimo exigido em disco.
 * @param {boolean} [options.strictLength=false] Exige igualdade exata com `fileLength` quando presente.
 * @param {(message: object, type: string, opts: object) => Promise<NodeJS.ReadableStream>} [options.downloadFn] Função de download injetável (testes).
 * @param {AbortSignal} [options.signal] Sinal opcional para cancelamento.
 * @param {(progress: { bytes: number, totalBytes: number|null, percent: number|null }) => void} [options.onProgress]
 * @returns {Promise<{filePath: string, sizeBytes: number, sha256: string, expectedBytes: number|null}>}
 * @throws {ViewerError}
 */
export async function downloadToTempFile({
  message,
  mediaType,
  mediaMessage,
  tempDir,
  timeoutMs,
  maxBytes,
  minFreeSpaceMB = 25,
  strictLength = false,
  downloadFn = null,
  signal,
  onProgress,
}) {
  if (signal?.aborted) {
    throw new ViewerError(ErrorCategory.TIMEOUT, 'download cancelado antes de iniciar', {
      stage: 'download-init',
    })
  }
  if (!tempDir || typeof tempDir !== 'string' || tempDir.includes('\0')) {
    throw new ViewerError(ErrorCategory.STORAGE, 'diretório temporário inválido', {
      stage: 'download-dir',
    })
  }

  try {
    await ensureDir(tempDir)
  } catch (error) {
    const cat = classifyError(error)
    throw new ViewerError(
      cat === ErrorCategory.UNKNOWN ? ErrorCategory.STORAGE : cat,
      `não foi possível preparar diretório temporário: ${error.message}`,
      { stage: 'download-dir', code: error.code }
    )
  }

  const expectedBytes = parseExpectedBytes(mediaMessage?.fileLength)
  const space = await diskSpace(tempDir)
  if (space) {
    const minBytes = Math.max(0, minFreeSpaceMB) * 1024 * 1024
    const required = expectedBytes ? Math.max(minBytes, expectedBytes) : minBytes
    if (space.free < required) {
      throw new ViewerError(
        ErrorCategory.NO_SPACE,
        `espaço insuficiente para download (${Math.round(space.free / (1024 * 1024))} MB livres)`,
        { stage: 'download-space' }
      )
    }
  }

  const downloadMediaMessage = downloadFn ?? api().downloadMediaMessage
  const filePath = await createTempFile(
    tempDir,
    'viewer',
    resolveExtension(mediaType, mediaMessage)
  )

  let writeStream = null
  let writeStreamError = null
  const hash = crypto.createHash('sha256')
  let timeoutHandle = null
  let sizeBytes = 0
  let sourceStream = null
  let onAbort = null

  try {
    writeStream = fs.createWriteStream(filePath, { mode: 0o600 })
    // Anexa listener de erro imediatamente para impedir uncaughtException se falhar antes do pipeline
    writeStream.on('error', (err) => {
      writeStreamError = err
    })

    sourceStream = await downloadMediaMessage(message, 'stream', {})
    if (!sourceStream || typeof sourceStream[Symbol.asyncIterator] !== 'function') {
      throw new ViewerError(ErrorCategory.CORRUPTED, 'stream de mídia inválido ou vazio', {
        stage: 'download-stream',
      })
    }

    if (writeStreamError) throw writeStreamError

    const guards = [
      new Promise((_, reject) => {
        timeoutHandle = setTimeout(() => {
          reject(
            new ViewerError(ErrorCategory.TIMEOUT, 'tempo de download excedido', {
              stage: 'download-stream',
            })
          )
          sourceStream?.destroy?.()
          writeStream?.destroy?.()
        }, timeoutMs)
      }),
    ]

    if (signal) {
      guards.push(
        new Promise((_, reject) => {
          onAbort = () => {
            reject(
              new ViewerError(ErrorCategory.TIMEOUT, 'download cancelado', {
                stage: 'download-stream',
              })
            )
            sourceStream?.destroy?.()
            writeStream?.destroy?.()
          }
          signal.addEventListener('abort', onAbort, { once: true })
        })
      )
    }

    const transfer = pipeline(
      sourceStream,
      async function* enforceLimitAndHash(source) {
        for await (const chunk of source) {
          if (writeStreamError) throw writeStreamError
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          sizeBytes += buf.length
          if (sizeBytes > maxBytes) {
            throw new ViewerError(ErrorCategory.CORRUPTED, 'mídia acima do limite configurado', {
              stage: 'download-limit',
            })
          }
          hash.update(buf)
          if (onProgress) {
            const percent = expectedBytes
              ? Math.min(100, Math.round((sizeBytes / expectedBytes) * 100))
              : null
            onProgress({ bytes: sizeBytes, totalBytes: expectedBytes, percent })
          }
          yield buf
        }
      },
      writeStream
    )

    await Promise.race([transfer, ...guards])

    if (writeStreamError) throw writeStreamError

    const stats = await fsp.stat(filePath)
    if (stats.size === 0) {
      throw new ViewerError(ErrorCategory.CORRUPTED, 'download interrompido (arquivo de 0 bytes)', {
        stage: 'download-validate',
      })
    }

    if (expectedBytes !== null) {
      const incomplete = strictLength
        ? stats.size !== expectedBytes
        : expectedBytes > 128 && stats.size < expectedBytes - 64
      if (incomplete) {
        throw new ViewerError(
          ErrorCategory.CORRUPTED,
          `download incompleto (${stats.size} de ${expectedBytes} bytes esperados)`,
          { stage: 'download-validate', actualBytes: stats.size, expectedBytes }
        )
      }
    }

    const sha256 = hash.digest('hex')
    log.debug(`download validado em temporário (${stats.size} bytes, sha256=${sha256.slice(0, 12)})`)
    return { filePath, sizeBytes: stats.size, sha256, expectedBytes }
  } catch (error) {
    sourceStream?.destroy?.()
    await closeWriteStreamSafely(writeStream)
    await removeSilently(filePath)
    if (error instanceof ViewerError) throw error
    const cat = classifyError(error)
    throw new ViewerError(
      cat,
      error?.message || 'falha no download de mídia',
      { stage: error?.meta?.stage || 'download-stream', code: error?.code }
    )
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    sourceStream?.destroy?.()
  }
}
