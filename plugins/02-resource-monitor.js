/**
 * Plugin 02 — Resource Monitor
 * Monitora memória RSS e emite alerta interno caso ultrapasse o limite configurado.
 */

export default {
  name: 'resource-monitor',
  version: '2.0.0',
  apiVersion: 2,
  description: 'Monitora uso de memória RAM e avisa picos de consumo',
  permissions: ['events:read', 'notifications:emit'],

  register(ctx) {
    this.timer = null
    this.highWaterMB = 350
    this.ctx = ctx
  },

  start() {
    this.timer = setInterval(() => {
      const rssMB = Math.round(process.memoryUsage().rss / (1024 * 1024))
      if (rssMB > this.highWaterMB) {
        this.ctx.notify('Alerta de Memória', `Uso de RAM em ${rssMB} MB`, 'warn')
      }
    }, 60000)
    this.timer.unref()
  },

  stop() {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  },

  healthCheck() {
    return { status: 'ok', rssMB: Math.round(process.memoryUsage().rss / (1024 * 1024)) }
  },
}
