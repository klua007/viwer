/**
 * @file src/utils/text.js
 * @module utils/text
 *
 * Utilitários de apresentação de terminal: cores ANSI, caixas, barras e
 * fallback automático para terminais sem suporte a cores ou Unicode.
 * Implementação nativa (sem dependências externas).
 */

const ESC = '\x1b['

/** Detecta suporte a cores ANSI no terminal atual. */
export function supportsColor() {
  if (process.env.NO_COLOR !== undefined) return false
  if (process.env.TERM === 'dumb') return false
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0') return true
  return Boolean(process.stdout.isTTY)
}

/** Detecta suporte a caracteres Unicode no terminal atual. */
export function supportsUnicode() {
  if (process.env.VIEWER_ASCII === '1') return false
  if (process.env.TERM === 'dumb') return false
  const lc = (process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || '').toUpperCase()
  if (lc === 'C' || lc === 'POSIX') return false
  return true
}

function paint(text, code, forceDisable = false) {
  if (forceDisable || !supportsColor()) return String(text)
  return `${ESC}${code}m${text}${ESC}0m`
}

/** Paleta mínima e consistente do Viewer. */
export const color = {
  reset: (t) => paint(t, 0),
  bold: (t) => paint(t, 1),
  dim: (t) => paint(t, 2),
  red: (t) => paint(t, 31),
  green: (t) => paint(t, 32),
  yellow: (t) => paint(t, 33),
  blue: (t) => paint(t, 34),
  magenta: (t) => paint(t, 35),
  cyan: (t) => paint(t, 36),
  white: (t) => paint(t, 37),
  gray: (t) => paint(t, 90),
  /** Roxo / grafite (256-cores com fallback para magenta/gray). */
  purple: (t) => (supportsColor() ? `${ESC}38;5;141m${t}${ESC}0m` : String(t)),
  graphite: (t) => (supportsColor() ? `${ESC}38;5;244m${t}${ESC}0m` : String(t)),
}

/** Sequências de controle de tela. */
export const ansi = {
  clearScreen: `${ESC}2J${ESC}H`,
  hideCursor: `${ESC}?25l`,
  showCursor: `${ESC}?25h`,
  home: `${ESC}H`,
  moveTo: (row, col = 1) => `${ESC}${row};${col}H`,
  clearLine: `${ESC}2K`,
  up: (n = 1) => `${ESC}${n}A`,
  altScreenOn: `${ESC}?1049h`,
  altScreenOff: `${ESC}?1049l`,
}

/** Largura visível de uma string (remove códigos ANSI para medir). */
export function visibleLength(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/\u001b\[[0-9;]*m/g, '').length
}

/** Remove códigos ANSI de um texto. */
export function stripAnsi(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/\u001b\[[0-9;]*m/g, '')
}

/** Trunca texto preservando a largura visível. */
export function truncate(text, max, suffix = supportsUnicode() ? '…' : '...') {
  const str = String(text)
  if (visibleLength(str) <= max) return str
  let out = ''
  let width = 0
  for (const ch of str) {
    width += 1
    if (width > max - suffix.length) break
    out += ch
  }
  return out + suffix
}

/** Preenche/alinha um texto dentro de uma largura visível. */
export function pad(text, width) {
  const missing = width - visibleLength(text)
  return missing > 0 ? text + ' '.repeat(missing) : text
}

/** Centraliza um texto dentro de uma largura visível. */
export function center(text, width) {
  const missing = width - visibleLength(text)
  if (missing <= 0) return text
  const left = Math.floor(missing / 2)
  return ' '.repeat(left) + text + ' '.repeat(missing - left)
}

/**
 * Barra de progresso textual com fallback ASCII.
 * @param {number} ratio Fração 0..1.
 * @param {number} [size=20] Largura da barra.
 * @param {{ ascii?: boolean }} [options] Opções.
 * @returns {string}
 */
export function progressBar(ratio, size = 20, options = {}) {
  const ascii = options.ascii ?? !supportsUnicode()
  const clamped = Math.max(0, Math.min(1, Number(ratio) || 0))
  const filled = Math.round(clamped * size)
  const fullChar = ascii ? '#' : '█'
  const emptyChar = ascii ? '-' : '░'
  return fullChar.repeat(filled) + emptyChar.repeat(size - filled)
}

/**
 * Constrói uma caixa Unicode (ou ASCII em terminais sem Unicode).
 * @param {string} title Título da caixa.
 * @param {string[]} lines Linhas de conteúdo.
 * @param {number} [width=64] Largura externa total.
 * @param {{ titlePaint?: (s: string) => string, borderPaint?: (s: string) => string, ascii?: boolean }} [options]
 * @returns {string[]}
 */
export function box(title, lines, width = 64, options = {}) {
  const ascii = options.ascii ?? !supportsUnicode()
  const tl = ascii ? '+' : '╭'
  const tr = ascii ? '+' : '╮'
  const bl = ascii ? '+' : '╰'
  const br = ascii ? '+' : '╯'
  const h = ascii ? '-' : '─'
  const v = ascii ? '|' : '│'
  const titlePaint = options.titlePaint ?? color.cyan
  const borderPaint = options.borderPaint ?? ((s) => s)

  const inner = width - 2
  const out = []

  if (title) {
    const label = ` ${title} `
    const lineW = Math.max(0, inner - visibleLength(label))
    const left = 2
    out.push(
      borderPaint(tl + h) + titlePaint(label) + borderPaint(h.repeat(Math.max(0, lineW - left)) + tr)
    )
  } else {
    out.push(borderPaint(tl + h.repeat(inner) + tr))
  }

  for (const raw of lines) {
    out.push(borderPaint(`${v} `) + pad(truncate(raw, inner - 2), inner - 2) + borderPaint(` ${v}`))
  }
  out.push(borderPaint(bl + h.repeat(inner) + br))
  return out
}

export function divider(width = 64, char = supportsUnicode() ? '═' : '=') {
  return char.repeat(width)
}

export function formatBytes(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = Number(bytes) || 0
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i += 1
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[i]}`
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g

export function sanitizeForDisplay(value, max = 80) {
  return truncate(
    String(value ?? '')
      .replace(CONTROL_CHARS, ' ')
      .trim(),
    max
  )
}
