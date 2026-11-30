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

## Armazenamento Persistente de Mídias & Termux

Por padrão (`media.saveToDisk: true`), toda mídia recuperada é gravada em `media.saveDir` (`media/saved`, organizada por tipo) **antes** da remoção do temporário, com:
- escrita segura via `.tmp` na mesma partição + `fsync` + `rename` atômico;
- confirmação pós-escrita obrigatória (`stat` > 0 bytes + recálculo de **SHA-256** no disco);
- nomes únicos sem colisão (`arquivo.jpg`, `arquivo-2.jpg`...);
- retry controlado apenas para falhas transitórias (`NETWORK`, `TIMEOUT`, `EBUSY`/`EMFILE`), sem loops infinitos em erros de permissão ou falta de espaço.

### Termux / Android (Interno vs Compartilhado)
- **Armazenamento privado (`media/saved`)**: funciona sem permissão extra e persiste após reinício, mas não aparece em galerias/gerenciadores de arquivos comuns do Android.
- **Armazenamento compartilhado (`~/storage/shared/Download/Viewer`)**: visível na Galeria/Arquivos do Android. No Termux, execute antes:
  ```bash
  termux-setup-storage
  ```
  E autorize **"Arquivos e Mídia"** para o app Termux nas Configurações do Android.
- **Teste de gravação em produção:** use `/storage` no menu ou `./viewerctl storage` no terminal para testar criar, gravar, validar SHA-256 e remover um arquivo real no diretório configurado.

