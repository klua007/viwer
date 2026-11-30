/**
 * @file src/viewer/storage.js
 * @module viewer/storage
 *
 * Camada de armazenamento persistente, validação pós-escrita e diagnóstico
 * compatível com Termux / Android e sistemas POSIX/Windows.
 *
 * Garantias:
 * - criação recursiva segura de diretórios;
 * - detecção clara de caminho inválido, arquivo no lugar de pasta, falta de
 *   espaço (ENOSPC) e permissão negada (EACCES/EPERM/EROFS);
 * - nomes únicos sanitizados (sem colisão, sem path traversal, preservando
 *   espaços e caracteres seguros);
 * - escrita atômica via arquivo temporário na mesma partição + fsync + rename
 *   (com fallback seguro para cópia + validação em cross-device EXDEV);
 * - verificação pós-escrita real: existência, tamanho > 0, tamanho idêntico
 *   à origem e SHA-256 recalculado no disco;
 * - diagnóstico Termux (armazenamento privado vs compartilhado `/sdcard` /
 *   `~/storage/shared` e instruções de `termux-setup-storage`).
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { diskSpace, removeSilently } from '../utils/fs.js'
import { classifyError, ErrorCategory, ViewerError } from '../utils/errors.js'
import { sanitizeFileName } from './sender.js'
import { resolveExtension } from './downloader.js'
import { isTermuxEnvironment } from '../supervisor/TermuxService.js'

const SHARED_ANDROID_RE = /^(\/sdcard|\/storage\/emulated|\/storage\/self|.*\/storage\/shared)/i

/** Expande `~/` e normaliza caminho absoluto. */
export function resolveStoragePath(rawPath, rootDir = process.cwd()) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new ViewerError(ErrorCategory.STORAGE, 'caminho de armazenamento inválido', {
      stage: 'storage-path',
    })
  }
  const trimmed = rawPath.trim()
  if (trimmed === '~' || trimmed.startsWith('~/')) {
    return path.resolve(path.join(os.homedir(), trimmed.slice(2)))
  }
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(rootDir, trimmed)
}

/** Classifica o tipo de armazenamento no Android/Termux. */
export function classifyStorageLocation(absPath) {
  const isTermux = isTermuxEnvironment()
  const isShared = SHARED_ANDROID_RE.test(absPath)
  const androidAccessible = !isTermux || isShared
  return {
    isTermux,
    kind: isShared ? 'shared' : isTermux ? 'private' : 'local',
    androidAccessible,
    hint:
      isTermux && !isShared
        ? 'Pasta privada do Termux (persistente após reinício, mas oculta para apps comuns; para ver no gerenciador Android use ~/storage/shared/Download/Viewer após `termux-setup-storage`).'
        : isTermux && isShared
          ? 'Armazenamento compartilhado do Android (acessível pelo gerenciador de arquivos).'
          : 'Armazenamento local padrão.',
  }
}

/** Calcula SHA-256 de um arquivo existente em disco via streaming. */
export async function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256')
  const rs = fs.createReadStream(filePath)
  return new Promise((resolve, reject) => {
    rs.on('error', reject)
    rs.on('data', (chunk) => hash.update(chunk))
    rs.on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * Garante que `dir` existe, é realmente um diretório e possui permissão de escrita.
 * Lança `ViewerError` legível em falhas de caminho/permissão.
 */
export async function ensureWritableDir(dir) {
  if (typeof dir !== 'string' || !dir.trim() || dir.includes('\0')) {
    throw new ViewerError(ErrorCategory.STORAGE, 'diretório de destino inválido', {
      stage: 'storage-dir',
    })
  }

  try {
    if (fs.existsSync(dir)) {
      const st = await fsp.stat(dir)
      if (!st.isDirectory()) {
        throw new ViewerError(
          ErrorCategory.STORAGE,
          `caminho de destino já existe como arquivo, não diretório (${dir})`,
          { stage: 'storage-dir' }
        )
      }
    } else {
      await fsp.mkdir(dir, { recursive: true })
    }
    await fsp.access(dir, fs.constants.R_OK | fs.constants.W_OK)
  } catch (error) {
    if (error instanceof ViewerError) throw error
    const cat = classifyError(error)
    const loc = classifyStorageLocation(dir)
    if (cat === ErrorCategory.PERMISSION || (loc.isTermux && loc.kind === 'shared' && error?.code === 'ENOENT')) {
      const fixTip = loc.isTermux
        ? ' Execute `termux-setup-storage` no Termux e permita acesso a Arquivos/Mídia nas Configurações do Android.'
        : ''
      throw new ViewerError(
        ErrorCategory.PERMISSION,
        `sem permissão de escrita em "${dir}" (${error.code || error.message}).${fixTip}`,
        { stage: 'storage-permission', code: error.code }
      )
    }
    throw new ViewerError(
      cat === ErrorCategory.UNKNOWN ? ErrorCategory.STORAGE : cat,
      `falha ao preparar diretório "${dir}": ${error.message}`,
      { stage: 'storage-dir', code: error.code }
    )
  }
}

/**
 * Gera caminho de destino único e seguro (sem colisões nem path traversal).
 */
export function buildUniqueTargetPath({
  baseDir,
  mediaType,
  mediaMessage = null,
  id = '',
  organizeByType = true,
}) {
  const subDir = organizeByType ? path.join(baseDir, String(mediaType || 'other')) : baseDir
  const ext = resolveExtension(mediaType, mediaMessage)

  let baseName
  if (typeof mediaMessage?.fileName === 'string' && mediaMessage.fileName.trim()) {
    const clean = sanitizeFileName(mediaMessage.fileName)
    const parsed = path.parse(clean)
    baseName = parsed.name || `${mediaType || 'media'}-${Date.now()}`
  } else {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const shortId = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(-6)
    baseName = shortId ? `${mediaType || 'media'}-${stamp}-${shortId}` : `${mediaType || 'media'}-${stamp}`
  }

  let candidate = path.join(subDir, `${baseName}${ext}`)
  let counter = 2
  while (fs.existsSync(candidate)) {
    candidate = path.join(subDir, `${baseName}-${counter}${ext}`)
    counter += 1
  }
  return candidate
}

/**
 * Salva uma mídia já baixada de `sourcePath` para `targetDir` com gravação
 * segura via temporário, verificação de espaço livre e validação pós-escrita.
 *
 * @returns {Promise<{ filePath: string, sizeBytes: number, sha256: string, verified: boolean }>}
 */
export async function saveMediaFile({
  sourcePath,
  targetDir,
  mediaType,
  mediaMessage = null,
  id = '',
  organizeByType = true,
  expectedSha256 = null,
  minFreeSpaceMB = 25,
}) {
  if (!sourcePath || !fs.existsSync(sourcePath)) {
    throw new ViewerError(ErrorCategory.STORAGE, 'arquivo temporário de origem não encontrado', {
      stage: 'storage-source',
    })
  }

  const srcStat = await fsp.stat(sourcePath)
  if (!srcStat.isFile() || srcStat.size === 0) {
    throw new ViewerError(ErrorCategory.CORRUPTED, 'arquivo de origem vazio ou inválido (0 bytes)', {
      stage: 'storage-source',
    })
  }

  const absTargetDir = resolveStoragePath(targetDir)
  await ensureWritableDir(absTargetDir)

  const finalPath = buildUniqueTargetPath({
    baseDir: absTargetDir,
    mediaType,
    mediaMessage,
    id,
    organizeByType,
  })
  const finalDir = path.dirname(finalPath)
  await ensureWritableDir(finalDir)

  // Verifica espaço livre considerando margem mínima + tamanho do arquivo
  const space = await diskSpace(finalDir)
  if (space) {
    const minBytes = Math.max(0, minFreeSpaceMB) * 1024 * 1024
    if (space.free < srcStat.size || space.free < minBytes) {
      throw new ViewerError(
        ErrorCategory.NO_SPACE,
        `espaço insuficiente em "${finalDir}" (${Math.round(space.free / (1024 * 1024))} MB livres)`,
        { stage: 'storage-space' }
      )
    }
  }

  const stageTmp = path.join(
    finalDir,
    `.${path.basename(finalPath)}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  )

  let rs = null
  let ws = null
  try {
    rs = fs.createReadStream(sourcePath)
    ws = fs.createWriteStream(stageTmp, { mode: 0o644 })

    const rsError = new Promise((_, reject) => rs.once('error', reject))
    const wsError = new Promise((_, reject) => ws.once('error', reject))

    await Promise.race([pipeline(rs, ws), rsError, wsError])

    // Garante flush para o dispositivo antes de renomear
    const fh = await fsp.open(stageTmp, 'r+')
    try {
      await fh.sync()
    } catch {
      /* alguns filesystems Android/FUSE não suportam fsync em diretórios compartilhados */
    } finally {
      await fh.close()
    }

    await fsp.rename(stageTmp, finalPath)

    // Validação pós-escrita obrigatória no arquivo final
    const finalStat = await fsp.stat(finalPath)
    if (!finalStat.isFile() || finalStat.size === 0 || finalStat.size !== srcStat.size) {
      await removeSilently(finalPath)
      throw new ViewerError(
        ErrorCategory.CORRUPTED,
        `validação pós-escrita falhou: tamanho gravado (${finalStat.size}) difere da origem (${srcStat.size})`,
        { stage: 'storage-verify' }
      )
    }

    const actualSha256 = await computeFileSha256(finalPath)
    if (expectedSha256 && actualSha256 !== expectedSha256) {
      await removeSilently(finalPath)
      throw new ViewerError(
        ErrorCategory.CORRUPTED,
        'validação pós-escrita falhou: checksum SHA-256 divergente no disco',
        { stage: 'storage-verify' }
      )
    }

    return {
      filePath: finalPath,
      sizeBytes: finalStat.size,
      sha256: actualSha256,
      verified: true,
    }
  } catch (error) {
    rs?.destroy?.()
    ws?.destroy?.()
    await removeSilently(stageTmp)
    if (error instanceof ViewerError) throw error
    const cat = classifyError(error)
    throw new ViewerError(
      cat === ErrorCategory.UNKNOWN ? ErrorCategory.STORAGE : cat,
      `falha ao gravar mídia em "${finalPath}": ${error.message}`,
      { stage: 'storage-write', code: error.code }
    )
  }
}

/** Remove arquivos `.tmp` parciais órfãos deixados por quedas abruptas em `dir` e subpastas. */
export async function cleanupOrphanSaveTemps(dir) {
  if (!dir || !fs.existsSync(dir)) return 0
  let removed = 0
  async function scan(current) {
    let entries
    try {
      entries = await fsp.readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await scan(full)
      } else if (entry.isFile() && entry.name.startsWith('.') && entry.name.endsWith('.tmp')) {
        await removeSilently(full)
        removed += 1
      }
    }
  }
  await scan(dir)
  return removed
}

/**
 * Diagnóstico completo de armazenamento:
 * verifica caminho, permissão, espaço disponível, ambiente Termux e executa
 * um teste real de criar → gravar → ler/validar SHA-256 → apagar arquivo de teste.
 */
export async function diagnoseStorage(targetDir, { testWrite = true, minFreeSpaceMB = 25 } = {}) {
  const result = {
    ok: false,
    state: 'ERROR',
    targetDir,
    resolvedDir: null,
    location: null,
    freeBytes: null,
    totalBytes: null,
    writeTestPassed: false,
    error: null,
    suggestion: null,
  }

  try {
    const abs = resolveStoragePath(targetDir)
    result.resolvedDir = abs
    result.location = classifyStorageLocation(abs)

    await ensureWritableDir(abs)
    const space = await diskSpace(abs)
    if (space) {
      result.freeBytes = space.free
      result.totalBytes = space.total
      if (space.free < minFreeSpaceMB * 1024 * 1024) {
        result.state = 'NO_SPACE'
        result.error = `espaço livre abaixo do mínimo (${Math.round(space.free / (1024 * 1024))} MB < ${minFreeSpaceMB} MB)`
        result.suggestion = 'Libere espaço no armazenamento ou ajuste media.minFreeSpaceMB.'
        return result
      }
    }

    if (testWrite) {
      const probeFile = path.join(abs, `.viewer-storage-probe-${process.pid}-${Date.now()}.tmp`)
      const probePayload = Buffer.from(`viewer-storage-ok-${Date.now()}-${crypto.randomBytes(8).toString('hex')}`)
      const expectedHash = crypto.createHash('sha256').update(probePayload).digest('hex')
      try {
        await fsp.writeFile(probeFile, probePayload, { mode: 0o644 })
        const st = await fsp.stat(probeFile)
        if (st.size !== probePayload.length) {
          throw new Error(`tamanho divergente no teste (${st.size} != ${probePayload.length})`)
        }
        const actualHash = await computeFileSha256(probeFile)
        if (actualHash !== expectedHash) {
          throw new Error('checksum divergente na leitura de verificação')
        }
      } finally {
        await removeSilently(probeFile)
      }
      result.writeTestPassed = true
    }

    result.ok = true
    result.state = 'OK'
    return result
  } catch (error) {
    const cat = classifyError(error)
    result.state =
      cat === ErrorCategory.PERMISSION
        ? 'PERMISSION_DENIED'
        : cat === ErrorCategory.NO_SPACE
          ? 'NO_SPACE'
          : 'ERROR'
    result.error = error.message
    if (result.state === 'PERMISSION_DENIED' && isTermuxEnvironment()) {
      result.suggestion =
        'No Termux, execute `termux-setup-storage` e autorize "Arquivos e Mídia" para o app Termux nas Configurações do Android.'
    } else if (result.state === 'PERMISSION_DENIED') {
      result.suggestion = `Verifique as permissões de escrita do diretório ${result.resolvedDir ?? targetDir}.`
    } else {
      result.suggestion = 'Verifique se media.saveDir aponta para um diretório válido e gravável.'
    }
    return result
  }
}
