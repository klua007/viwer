/**
 * @file src/terminal/theme.js
 * @module terminal/theme
 *
 * Sistema de temas visuais do Dashboard Terminal V3.
 *
 * Temas oficiais:
 * - VOID PURPLE   (padrão: preto, grafite, roxo, verde, vermelho, amarelo, branco)
 * - MATRIX GREEN
 * - OCEAN BLUE
 * - CRIMSON RED
 * - MINIMAL WHITE
 * - MONOCHROME    (zero ANSI, fallback universal)
 */

import { color } from '../utils/text.js'

const id = (t) => String(t)

const voidPurpleTheme = {
  name: 'void-purple',
  displayName: 'VOID PURPLE',
  frame: color.graphite,
  title: (t) => color.bold(color.purple(t)),
  brand: (t) => color.bold(color.purple(t)),
  label: color.graphite,
  value: color.white,
  ok: color.green,
  warn: color.yellow,
  error: color.red,
  info: color.purple,
  muted: color.dim,
  bar: { filled: color.purple, empty: color.graphite },
  log: {
    trace: color.gray,
    debug: color.graphite,
    info: color.white,
    success: color.green,
    warn: color.yellow,
    error: color.red,
    fatal: (t) => color.bold(color.red(t)),
  },
}

const matrixGreenTheme = {
  ...voidPurpleTheme,
  name: 'matrix-green',
  displayName: 'MATRIX GREEN',
  frame: color.green,
  title: (t) => color.bold(color.green(t)),
  brand: (t) => color.bold(color.green(t)),
  info: color.green,
  bar: { filled: color.green, empty: color.gray },
}

const oceanBlueTheme = {
  ...voidPurpleTheme,
  name: 'ocean-blue',
  displayName: 'OCEAN BLUE',
  frame: color.cyan,
  title: (t) => color.bold(color.cyan(t)),
  brand: (t) => color.bold(color.blue(t)),
  info: color.cyan,
  bar: { filled: color.cyan, empty: color.gray },
}

const crimsonRedTheme = {
  ...voidPurpleTheme,
  name: 'crimson-red',
  displayName: 'CRIMSON RED',
  frame: color.red,
  title: (t) => color.bold(color.red(t)),
  brand: (t) => color.bold(color.red(t)),
  info: color.yellow,
  bar: { filled: color.red, empty: color.gray },
}

const minimalWhiteTheme = {
  ...voidPurpleTheme,
  name: 'minimal-white',
  displayName: 'MINIMAL WHITE',
  frame: color.white,
  title: (t) => color.bold(color.white(t)),
  brand: (t) => color.bold(color.white(t)),
  label: color.gray,
  info: color.white,
  bar: { filled: color.white, empty: color.gray },
}

const monochromeTheme = {
  name: 'monochrome',
  displayName: 'MONOCHROME',
  frame: id,
  title: id,
  brand: id,
  label: id,
  value: id,
  ok: id,
  warn: id,
  error: id,
  info: id,
  muted: id,
  bar: { filled: id, empty: id },
  log: {
    trace: id,
    debug: id,
    info: id,
    success: id,
    warn: id,
    error: id,
    fatal: id,
  },
}

const themes = {
  'void-purple': voidPurpleTheme,
  'matrix-green': matrixGreenTheme,
  'ocean-blue': oceanBlueTheme,
  'crimson-red': crimsonRedTheme,
  'minimal-white': minimalWhiteTheme,
  monochrome: monochromeTheme,
  default: voidPurpleTheme,
}

export function normalizeThemeName(name = 'void-purple') {
  const key = String(name || 'void-purple')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
  if (key === 'default') return 'void-purple'
  return key
}

export function getTheme(name = 'void-purple') {
  const normalized = normalizeThemeName(name)
  return themes[normalized] ?? voidPurpleTheme
}

export function listThemes() {
  return Object.entries(themes)
    .filter(([key]) => key !== 'default')
    .map(([key, value]) => ({ id: key, label: value.displayName ?? key.toUpperCase() }))
}

export function registerTheme(name, theme) {
  const key = normalizeThemeName(name)
  themes[key] = { ...voidPurpleTheme, ...theme, name: key }
  return key
}
