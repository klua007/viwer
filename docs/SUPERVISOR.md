# Viewer Supervisor & Watchdog 24/7

O módulo **Supervisor** (`src/supervisor/Supervisor.js` e `scripts/supervisor.js`) executa o Viewer V2 como um processo filho isolado (`--supervised`), mantendo monitoramento externo contínuo sem depender da sobrevivência do processo principal.

## Arquitetura

```
./viewerctl / runit (sv)
        │
        ▼
scripts/supervisor.js  (Supervisor + Watchdog independente)
   ├── InstanceLock (data/runtime/supervisor.pid)
   ├── RotatingWriter (logs/supervisor.log)
   ├── RestartBudget + Backoff Exponencial + Jitter
   └── Filho: node index.js --supervised
          ├── InstanceLock (data/runtime/viewer.pid)
          ├── HeartbeatEmitter (data/runtime/heartbeat.json + IPC)
          └── Connection Engine (reconexão WhatsApp independente)
```

## Separação de responsabilidades

- **Quedas temporárias do WhatsApp** (428, 408, troca de rede Wi-Fi/4G): tratadas exclusivamente pelo **Connection Engine**. O Supervisor marca a saúde apenas como `DEGRADED` e **não** mata nem reinicia o processo Node.js.
- **Falhas do processo Node.js** (crash, `SIGKILL`, `OUT_OF_MEMORY`, `EVENT_LOOP_BLOCKED`, falha de módulo crítico ou DB inacessível): detectadas pelo Watchdog e recuperadas automaticamente com backoff exponencial.
- **Falhas permanentes** (`SESSION_INVALID` código `10`, `CONFIG_ERROR` código `11`, `DEPENDENCY_ERROR` código `12`): interrompem o loop de reinício (`PAUSED_PERMANENT_ERROR`) para proteger a sessão e os recursos do dispositivo.

## Backoff exponencial e janela anti-loop

| Tentativa | Delay base padrão | Com jitter (±20%) |
| --- | --- | --- |
| 1 | 3s | 2.4s – 3.6s |
| 2 | 6s | 4.8s – 7.2s |
| 3 | 12s | 9.6s – 14.4s |
| 4 | 24s | 19.2s – 28.8s |
| Teto | `maxRestartDelayMs` (60s) | até 60s |

- Após `stableResetAfterMs` (padrão `300000ms` = 5 min) de execução saudável, o contador de falhas consecutivas volta a `0`.
- Se exceder `maxRestartsPerWindow` (padrão `10`) dentro de `restartWindowMs` (`600000ms` = 10 min), o Supervisor entra em `CIRCUIT_STOPPED`.

## Configuração (`viewer.config.json`)

```json
"supervisor": {
  "enabled": true,
  "watchdogEnabled": true,
  "heartbeatIntervalMs": 10000,
  "heartbeatTimeoutMs": 45000,
  "maxMemoryMB": 450,
  "maxEventLoopLagMs": 5000,
  "restartOnCrash": true,
  "restartOnUnhealthy": true,
  "baseRestartDelayMs": 3000,
  "maxRestartDelayMs": 60000,
  "restartBackoffMultiplier": 2,
  "restartJitter": true,
  "stableResetAfterMs": 300000,
  "maxRestartsPerWindow": 10,
  "restartWindowMs": 600000,
  "autoStart": false,
  "wakeLock": false,
  "runtimeDir": "data/runtime"
}
```

## CLI `./viewerctl` e scripts npm

| Comando | npm script | Função |
| --- | --- | --- |
| `./viewerctl start` | `npm run service:start` | Inicia Supervisor em segundo plano (ou `sv up viewer` no Termux) |
| `./viewerctl stop` | `npm run service:stop` | Encerra Supervisor e Viewer com segurança |
| `./viewerctl restart` | `npm run service:restart` | Reinicia o serviço |
| `./viewerctl status` | `npm run service:status` | Painel de status (PID, uptime, health, restarts, Termux) |
| `./viewerctl logs` | `npm run service:logs` | Exibe `logs/supervisor.log` (`--app` para `logs/viewer.log`) |
| `./viewerctl health` | `npm run service:health` | Avalia heartbeat, RAM, event loop e energia do Android |
| `./viewerctl install-service` | `npm run service:install` | Instala serviço `runit` (`$PREFIX/var/service/viewer`) |
| `./viewerctl uninstall-service` | `npm run service:uninstall` | Remove o serviço preservando sessão/banco/config |
| `./viewerctl enable` | `npm run service:enable` | Habilita autostart no `Termux:Boot` |
| `./viewerctl disable` | `npm run service:disable` | Desabilita autostart |
| `./viewerctl repair` | `npm run service:repair` | Limpa locks obsoletos/temporários e roda `Doctor --fix` |
