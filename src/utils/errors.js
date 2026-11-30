/**
 * @file src/utils/errors.js
 * @module utils/errors
 *
 * Classificação de erros do Viewer.
 * Todo erro recebe uma categoria estável para logs, estatísticas e decisões
 * de recuperação (retry/ignorar), sem expor dados sensíveis.
 */

/** Categorias de erro conhecidas. */
export const ErrorCategory = Object.freeze({
  /** Mídia expirada no servidor (View Once vencida/apagada). */
  EXPIRED: 'expired',
  /** Conteúdo ausente/corrompido/incompleto. */
  CORRUPTED: 'corrupted',
  /** Falha de rede temporária. */
  NETWORK: 'network',
  /** Falha no envio ao WhatsApp. */
  SEND: 'send',
  /** Operação demorou além do limite. */
  TIMEOUT: 'timeout',
  /** Permissão negada no sistema de arquivos / Android. */
  PERMISSION: 'permission',
  /** Disco ou armazenamento sem espaço disponível. */
  NO_SPACE: 'no-space',
  /** Caminho inválido, diretório inexistente ou falha de I/O de armazenamento. */
  STORAGE: 'storage',
  /** Mensagem não é View Once ou não possui mídia. */
  NOT_ELIGIBLE: 'not-eligible',
  /** Qualquer outra falha. */
  UNKNOWN: 'unknown',
})

/**
 * Erro estruturado do Viewer.
 * @augments Error
 */
export class ViewerError extends Error {
  /**
   * @param {string} category Uma das {@link ErrorCategory}.
   * @param {string} message Mensagem curta (sem dados sensíveis).
   * @param {object} [meta] Metadados seguros (ids, etapas).
   */
  constructor(category, message, meta = {}) {
    super(message)
    this.name = 'ViewerError'
    this.category = category
    this.meta = meta
  }
}

const NETWORK_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
])

const PERMISSION_CODES = new Set(['EACCES', 'EPERM', 'EROFS'])
const NO_SPACE_CODES = new Set(['ENOSPC', 'EDQUOT'])
const STORAGE_CODES = new Set([
  'ENOENT',
  'ENOTDIR',
  'EISDIR',
  'ENAMETOOLONG',
  'EMFILE',
  'ENFILE',
  'EBUSY',
  'EIO',
  'EINVAL',
])

/**
 * Classifica um erro arbitrário (Boom/axios/nativo/fs) em uma categoria.
 *
 * @param {unknown} error Erro capturado.
 * @returns {string} Categoria estável.
 */
export function classifyError(error) {
  if (error instanceof ViewerError) return error.category

  const status = error?.statusCode ?? error?.status ?? error?.response?.status
  if (status === 404 || status === 410) return ErrorCategory.EXPIRED
  if (status === 400) return ErrorCategory.CORRUPTED
  if (status === 408 || status === 499) return ErrorCategory.TIMEOUT

  const code = error?.code
  if (NETWORK_CODES.has(code)) return ErrorCategory.NETWORK
  if (PERMISSION_CODES.has(code)) return ErrorCategory.PERMISSION
  if (NO_SPACE_CODES.has(code)) return ErrorCategory.NO_SPACE
  if (STORAGE_CODES.has(code)) return ErrorCategory.STORAGE

  return ErrorCategory.UNKNOWN
}

/**
 * Indica se uma falha é transitória e elegível para retry controlado.
 * Falhas permanentes de permissão, falta de espaço, mídia expirada ou corrompida
 * NÃO entram em retry.
 *
 * @param {unknown} error Erro capturado.
 * @returns {boolean}
 */
export function isRetryableMediaError(error) {
  const cat = classifyError(error)
  if (cat === ErrorCategory.NETWORK || cat === ErrorCategory.TIMEOUT) return true
  if (cat === ErrorCategory.STORAGE && (error?.code === 'EBUSY' || error?.code === 'EMFILE')) {
    return true
  }
  return false
}

/**
 * Mensagem curta e segura para log (nunca inclui corpo de resposta).
 * @param {unknown} error Erro capturado.
 * @returns {string} Resumo do erro.
 */
export function describeError(error) {
  if (!error) return 'erro desconhecido'
  const category = classifyError(error)
  const stage = error?.meta?.stage ? `[${error.meta.stage}] ` : ''
  const detail = error?.message ? ` (${String(error.message).slice(0, 140)})` : ''
  return `${stage}${category}${detail}`
}
