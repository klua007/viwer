# Changelog — Viewer

Todas as alterações notáveis deste projeto são documentadas neste arquivo, seguindo [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/) e [SemVer](https://semver.org/).

## [2.0.0] - 2026-11-30

### Adicionado
- Governança e documentação técnica (`MASTER_PROGRESS.md`, `ROADMAP.md`, `SECURITY.md`, `CHANGELOG.md`).
- **Core V2**: `LifecycleManager`, `TaskQueue` com controle de concorrência/cancelamento, `CircuitBreaker` e `ErrorHandler` centralizado.
- **Connection Engine V2**: Máquina de estados formal (10 estados), backoff exponencial com jitter, suporte a QR Code opcional, proteção contra sockets duplicados, limpeza de timers/listeners e diagnóstico de instabilidade de rede.
- **Session Doctor PRO**: Bind padrão em `127.0.0.1`, autenticação por token, proteção CSRF, modo somente diagnóstico, histórico operacional, exportação sanitizada e UI dark aprimorada.
- **Media Engine V2**: Cancelamento via `AbortController`, sanitização estrita de nomes de arquivo, validação de mimetype, verificação de integridade SHA-256 e limpeza automática de temporários órfãos.
- **Dashboard Terminal V3**: 6 temas (`void-purple`, `matrix-green`, `ocean-blue`, `crimson-red`, `minimal-white`, `monochrome`), atualização diferencial sem cintilação, fallback ASCII/sem-cor e métricas estendidas.
- **Menu Interativo**: Roteador de comandos para terminal e WhatsApp com controle de acesso administrativo e confirmação em ações destrutivas.
- **Plugin Engine V2**: Manifesto formal, ciclo de vida completo, API v2 versionada, sandbox por permissões e 5 plugins de exemplo.
- **Config Engine V2 & Database Engine V2**: Perfis de desempenho (`LOW_RESOURCE`, `BALANCED`, `PERFORMANCE`, `DEBUG`), migrações automáticas, lock de concorrência, checksum de integridade, compactação e retenção.
- **Logger, Notificações & Stats**: 7 níveis de log com redação automática de segredos, notificações configuráveis com rate limiting, e relatórios de estatísticas por período/módulo.
- **Update Engine V3 & Doctor V3**: Atualização segura sem reset destrutivo, histórico de atualizações, testes pós-update, diagnóstico `OK`/`WARNING`/`ERROR`/`CRITICAL` separado de correção, e scripts `install.sh`, `install.ps1`, `setup.sh`, `start.sh`.

## [1.0.0] - 2026-09-27

### Inicial
- Recuperação de mídias View Once via resposta e reação sobre `@lucasmod/boruto-vk7-baileys`.
- Pareamento por Pairing Code internacional, cache com TTL, banco JSON atômico, Dashboard v1, Doctor v1, Updater v1 e Session Doctor v1.
