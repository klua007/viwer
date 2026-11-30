/**
 * Plugin 03 — Smart Notifications
 * Emite notificações estruturadas para mudanças críticas de conexão e recuperações.
 */

export default {
  name: 'smart-notifications',
  version: '2.0.0',
  apiVersion: 2,
  description: 'Notificações inteligentes de conexão e recuperação',
  permissions: ['events:read', 'notifications:emit'],

  register(ctx) {
    ctx.bus.safeOn('connection:state', ({ state, machineState }) => {
      if (state === 'open') {
        ctx.notify('Conexão Ativa', `Viewer conectado (${machineState ?? 'CONNECTED'})`, 'info')
      } else if (machineState === 'SESSION_INVALID') {
        ctx.notify('Sessão Inválida', 'Novo pareamento autorizado necessário', 'error')
      }
    })
  },
}
