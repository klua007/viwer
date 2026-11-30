/**
 * Plugin 01 — Stats Reporter
 * Registra marcos de recuperação de mídia sem expor conteúdo privado.
 */

export default {
  name: 'stats-reporter',
  version: '2.0.0',
  apiVersion: 2,
  description: 'Registra marcos de produtividade e estatísticas de recuperação',
  permissions: ['events:read', 'stats:read'],

  register(ctx) {
    this.count = 0
    ctx.bus.safeOn('viewer:recovery:complete', ({ mediaType, durationMs }) => {
      this.count += 1
      if (this.count % 5 === 0) {
        const snap = ctx.stats?.snapshot()
        ctx.logger.info(
          `marco de recuperações: ${this.count} nesta sessão (total acumulado: ${
            snap?.total?.mediaRecovered ?? this.count
          }, último: ${mediaType} em ${durationMs}ms)`
        )
      }
    })
  },

  healthCheck() {
    return { status: 'ok', trackedRecoveries: this.count ?? 0 }
  },
}
