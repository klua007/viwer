/**
 * Plugin 04 — Health Report
 * Registra o comando /plugins-health para inspeção rápida no menu.
 */

export default {
  name: 'health-report',
  version: '2.0.0',
  apiVersion: 2,
  description: 'Comando auxiliar de diagnóstico rápido de runtime',
  permissions: ['events:read', 'menu:register'],

  register(ctx) {
    ctx.registerCommand('health-plugin', {
      description: 'Relatório rápido de memória e tempo de execução do processo',
      privileged: false,
      handler: () => {
        const memMB = Math.round(process.memoryUsage().rss / (1024 * 1024))
        const upSec = Math.round(process.uptime())
        return `Runtime OK • Uptime ${upSec}s • RSS ${memMB} MB`
      },
    })
  },
}
