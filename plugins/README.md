# Plugins do Viewer V2 (Plugin Engine V2)

Coloque arquivos `.js` nesta pasta para estender o Viewer sem alterar o núcleo.
Os 5 plugins numerados (`01-*.js` a `05-*.js`) acompanham o projeto como extensões úteis prontas para uso.

## Manifesto V2

```js
export default {
  name: 'meu-plugin',
  version: '2.0.0',
  apiVersion: 2,
  description: 'Descrição curta',
  permissions: ['events:read'], // apenas as capacidades realmente necessárias
  dependencies: [],             // nomes de outros plugins obrigatórios

  register(ctx) {
    ctx.logger.info('plugin registrado')
  },
  init(ctx) {},
  start() {},
  stop() {},
  healthCheck() {
    return { status: 'ok' }
  },
}
```

## Permissões Disponíveis

- `events:read` — entrega `ctx.bus` (`safeOn`, `safeOnce`, `safeOff`)
- `config:read` — entrega `ctx.config.get(key)`
- `stats:read` — entrega `ctx.stats.snapshot()`
- `menu:register` — entrega `ctx.registerCommand(name, meta)`
- `theme:register` — entrega `ctx.registerTheme(name, themeDef)`
- `notifications:emit` — entrega `ctx.notify(title, message, level)`
