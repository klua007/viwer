/**
 * @file src/utils/fs.js
 * @module utils/fs
 *
 * Utilitários de sistema de arquivos: diretórios, escrita atômica,
 * permissões restritas e limpeza segura de arquivos temporários.
 * Usa apenas recursos nativos do Node.js.
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

/**
 * Garante que um diretório exista (criação recursiva).
 * @param {string} dir Caminho do diretório.
 * @param {number} [mode] Permissão POSIX opcional (ex.: 0o700).
 * @returns {Promise<void>}
 */
export async function ensureDir(dir, mode) {
  await fsp.mkdir(dir, { recursive: true, ...(mode ? { mode } : {}) })
}

/** Versão síncrona de {@link ensureDir}. */
export function ensureDirSync(dir, mode) {
  fs.mkdirSync(dir, { recursive: true, ...(mode ? { mode } : {}) })
}

/**
 * Aplica permissões restritas em sistemas POSIX (melhor esforço; não falha no Windows).
 * @param {string} target Arquivo ou diretório.
 * @param {number} [mode=0o700] Modo POSIX.
 * @returns {Promise<boolean>}
 */
export async function restrictPermissions(target, mode = 0o700) {
  if (process.platform === 'win32') return false
  try {
    await fsp.chmod(target, mode)
    return true
  } catch {
    return false
  }
}

/**
 * Verifica se um caminho existe.
 * @param {string} target Caminho.
 * @returns {Promise<boolean>}
 */
export async function exists(target) {
  try {
    await fsp.access(target)
    return true
  } catch {
    return false
  }
}

/**
 * Escrita atômica: grava em arquivo temporário e renomeia.
 * Evita corrupção em caso de queda de energia/processo.
 *
 * @param {string} file Caminho final.
 * @param {string|Buffer} data Conteúdo.
 * @param {{ mode?: number }} [options] Opções opcionais.
 * @returns {Promise<void>}
 */
export async function atomicWrite(file, data, options = {}) {
  const dir = path.dirname(file)
  await ensureDir(dir)
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
  )
  await fsp.writeFile(tmp, data, options.mode ? { mode: options.mode } : undefined)
  await fsp.rename(tmp, file)
}

/**
 * Cria um arquivo temporário único dentro de um diretório.
 * @param {string} dir Diretório base (será criado se necessário).
 * @param {string} prefix Prefixo do nome.
 * @param {string} ext Extensão (com ponto).
 * @returns {Promise<string>} Caminho absoluto do arquivo temporário.
 */
export async function createTempFile(dir, prefix, ext) {
  await ensureDir(dir)
  const safePrefix = String(prefix || 'tmp').replace(/[^a-zA-Z0-9_-]/g, '') || 'tmp'
  const safeExt =
    typeof ext === 'string' && /^\.[a-zA-Z0-9]{1,8}$/.test(ext) ? ext.toLowerCase() : '.bin'
  const name = `${safePrefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${safeExt}`
  return path.join(dir, name)
}

/**
 * Remove um arquivo ignorando erros (idempotente).
 * @param {string} file Caminho.
 * @returns {Promise<void>}
 */
export async function removeSilently(file) {
  try {
    await fsp.unlink(file)
  } catch {
    /* já removido ou inacessível — nada a fazer */
  }
}

/**
 * Remove arquivos temporários órfãos em `dir` mais antigos que `maxAgeMs`
 * (ou todos os arquivos `viewer-*` quando `maxAgeMs === 0`).
 *
 * @param {string} dir Diretório temporário.
 * @param {number} [maxAgeMs=3600000] Idade máxima em ms (0 = limpa todos os arquivos temporários).
 * @param {string} [prefix='viewer-'] Prefixo de segurança para não apagar outros arquivos.
 * @returns {Promise<number>} Quantidade de arquivos removidos.
 */
export async function cleanupTempFiles(dir, maxAgeMs = 3600000, prefix = 'viewer-') {
  if (!(await exists(dir))) return 0
  let removed = 0
  const now = Date.now()
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(prefix)) continue
      const fullPath = path.join(dir, entry.name)
      try {
        if (maxAgeMs > 0) {
          const st = await fsp.stat(fullPath)
          if (now - st.mtimeMs < maxAgeMs) continue
        }
        await fsp.unlink(fullPath)
        removed += 1
      } catch {
        /* arquivo já removido ou em uso */
      }
    }
  } catch {
    /* diretório inacessível */
  }
  return removed
}

/**
 * Restringe permissões de arquivo/diretório em modo síncrono (melhor esforço).
 * @param {string} targetPath Caminho.
 * @param {number} [mode=0o600] Modo POSIX.
 */
export function restrictPermissionsSync(targetPath, mode = 0o600) {
  try {
    fs.chmodSync(targetPath, mode)
  } catch {
    /* Windows/Termux sem suporte a chmod */
  }
}

/**
 * Espaço livre em bytes para o volume de um caminho.
 * Requer Node.js >= 19.6 (fs.statfs).
 * @param {string} target Caminho de referência.
 * @returns {Promise<{free: number, total: number}|null>}
 */
export async function diskSpace(target) {
  try {
    const stats = await fsp.statfs(target)
    return { free: stats.bavail * stats.bsize, total: stats.blocks * stats.bsize }
  } catch {
    return null
  }
}
