/**
 * Plugin 05 — Custom Themes
 * Registra temas extras (Cyber Amber e Nord Frost) no Dashboard V3.
 */

import { color } from '../src/utils/text.js'

export default {
  name: 'custom-themes',
  version: '2.0.0',
  apiVersion: 2,
  description: 'Adiciona temas extras Cyber Amber e Nord Frost ao Dashboard V3',
  permissions: ['theme:register'],

  register(ctx) {
    ctx.registerTheme('cyber-amber', {
      displayName: 'CYBER AMBER',
      frame: color.yellow,
      title: (t) => color.bold(color.yellow(t)),
      brand: (t) => color.bold(color.yellow(t)),
      info: color.yellow,
      bar: { filled: color.yellow, empty: color.gray },
    })

    ctx.registerTheme('nord-frost', {
      displayName: 'NORD FROST',
      frame: color.cyan,
      title: (t) => color.bold(color.white(t)),
      brand: (t) => color.bold(color.cyan(t)),
      info: color.cyan,
      bar: { filled: color.cyan, empty: color.white },
    })
  },
}
