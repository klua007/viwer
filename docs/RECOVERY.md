# Guia de Recuperação e Preservação de Dados

O Viewer V2 foi projetado para se recuperar de falhas transitórias **sem apagar sua sessão do WhatsApp, banco de dados, estatísticas, configuração ou plugins**.

## Categorias de falha (`data/runtime/recovery-history.json`)

| Categoria | Significado | Ação do Supervisor |
| --- | --- | --- |
| `CRASH` | Encerramento inesperado (ex.: `exit code != 0`) | Reinicia com backoff exponencial |
| `OUT_OF_MEMORY` | Consumo de RAM acima de `maxMemoryMB` ou OOM (`134`/`137`) | Encerra instância saturada e reinicia |
| `EVENT_LOOP_BLOCKED` | Heartbeat expirado ou lag acima de `maxEventLoopLagMs` | Aplica `SIGTERM`/`SIGKILL` e reinicia |
| `SYSTEM_SIGNAL` | Processo morto por sinal externo (`SIGKILL`, `SIGTERM`) | Reinicia automaticamente |
| `FATAL_ERROR` | Banco inacessível ou falha de módulo crítico | Reinicia após diagnóstico |
| `SESSION_INVALID` | Exit code `10` / sessão invalidada pelo WhatsApp | **Para reinícios** e preserva `session/` para re-pareamento autorizado |
| `CONFIG_ERROR` | Exit code `11` / erro estrutural grave de configuração | **Para reinícios** até correção (`npm run config:fix`) |
| `DEPENDENCY_ERROR` | Exit code `12` / módulo ausente | **Para reinícios** (`npm ci` necessário) |
| `MANUAL_STOP` | Encerramento normal ou via `./viewerctl stop` | Encerra limpo |

## Preservação de sessão e dados

- **Nunca** há remoção silenciosa de `session/`, `data/viewer.db.json`, `viewer.config.json`, `plugins/` ou `logs/`.
- Se o WhatsApp encerrar a sessão (`401` / `loggedOut`), o processo sai com código `10` (`SESSION_INVALID`). O Supervisor interrompe o loop de reinicializações para evitar bloqueio/banimento por tentativas inválidas repetidas.
- Todos os logs em `logs/supervisor.log` e relatórios em `data/runtime/recovery-history.json` passam por `sanitizeLogText()` para ocultar tokens, chaves, números de telefone e códigos de pareamento.

## Reparo rápido e seguro

Se uma queda brusca deixar locks ou temporários órfãos:

```bash
./viewerctl repair
```

O comando remove apenas locks `.pid` obsoletos (validados por PID e cmdline) e arquivos temporários em `data/temp/`, executando em seguida o diagnóstico `DoctorService --fix` sem apagar credenciais.
