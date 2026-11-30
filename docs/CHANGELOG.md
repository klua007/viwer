# Changelog — Viewer

## [2.0.0] - 2026-11-30

### Adicionado
- **Connection Engine V2**: máquina de 10 estados (`INITIALIZING` a `STOPPED`), suporte completo a QR Code e Pairing Code, backoff exponencial com jitter, detector de suspensão do sistema, diagnóstico de instabilidade de rede e inspeção de integridade de sessão.
- **Core V2 & Media Engine V2**: `TaskQueue`, `CircuitBreaker`, `ErrorHandler`, `LifecycleManager`, validação de SHA-256 em streaming, eventos de progresso e limpeza automática de temporários órfãos.
- **Session Doctor PRO (`2.0.0`)**: binding local padrão (`127.0.0.1`), autenticação por token, proteção CSRF, modo `--diagnose-only`, histórico `.doctor-history.json`, reset com confirmação explícita e exportação sanitizada.
- **Dashboard Terminal V3**: 6 temas (`VOID PURPLE`, `MATRIX GREEN`, `OCEAN BLUE`, `CRIMSON RED`, `MINIMAL WHITE`, `MONOCHROME`), fallback ASCII/sem cores e renderização diferencial por linha.
- **Menu V2 & Plugin Engine V2**: 15 comandos (`/menu`..`/about`) com bloqueio de terceiros, manifesto com permissões e dependências, + 5 plugins oficiais em `plugins/`.
- **Subsistemas V2**: Config V2 (perfis e migração v1→v2), Database V2 (checksum SHA-256, backup e compactação), Logger V2 (`TRACE`–`FATAL` + sanitização + consulta), Notifications V2 (preferências + rate limit) e Stats V2 (diária/semanal/mensal/total).
- **Update Engine V3, Doctor V3 & Scripts**: canais `stable`/`beta`/`dev`, verificação de `origin`, rollback seguro sem force-push, Doctor V3 com severidades `OK/WARNING/ERROR/CRITICAL` + `--json`/`--fix`, e scripts `install.sh`, `install.ps1`, `setup.sh`, `start.sh`.
- **Benchmarks**: `npm run bench` e documentação em `docs/BENCHMARKS.md`.

### Corrigido
- Remoção garantida de listeners de sockets anteriores ao reconectar (`src/events/index.js` e `src/connection/Connection.js`).
- Sanitização de `fileName` e validação de `mimetype` contra injeção/path traversal (`src/viewer/sender.js`).
- Suporte a cancelamento com `AbortSignal` no download e envio de mídias.
