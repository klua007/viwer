# Viewer V2 — Master Progress

> Acompanhamento técnico contínuo da evolução do **Viewer** (repositório oficial: `klua007/viwer`).

## Status Geral das Fases

| Fase | Escopo | Status | Observações |
| ---- | ------ | ------ | ----------- |
| Fase 1 | Auditoria completa e correção de bugs críticos | Concluída | Auditoria de todos os módulos; correções de path traversal, vazamento de listeners e documentação base |
| Fase 2 | Viewer Connection Engine V2 | Em andamento | Máquina de estados (10 estados), backoff com jitter, QR/Pairing, diagnóstico de rede |
| Fase 3 | Session Doctor PRO | Pendente | Localhost padrão, proteção CSRF/auth, sanitização, modo diagnóstico, UI dark aprimorada |
| Fase 4 | Core V2, Media Engine V2 e Estabilidade | Pendente | Lifecycle, TaskQueue limitada, CircuitBreaker, streaming com AbortController e hash |
| Fase 5 | Dashboard Terminal V3 | Pendente | 6 temas (Void Purple padrão), diff rendering, fallback ASCII, métricas estendidas |
| Fase 6 | Menu Interativo & Plugin Engine V2 | Pendente | Comandos /menu../about, autorização admin, API v2, sandbox por permissões, 5 plugins |
| Fase 7 | Config V2, Database V2, Logger, Notificações & Stats | Pendente | Perfis, migrações, lock de escrita, redação de segredos, rate-limit, relatórios |
| Fase 8 | Update Engine V3 & Doctor V3 | Pendente | Rollback seguro não-destrutivo, histórico, níveis OK/WARNING/ERROR/CRITICAL, JSON |
| Fase 9 | Segurança, Otimização & Scripts de Instalação | Pendente | `install.sh`, `install.ps1`, `setup.sh`, `start.sh`, benchmarks reproduzíveis |
| Fase 10 | Testes, Documentação Final e Entrega | Pendente | Suíte completa, lint, config:check, testes do Session Doctor |

## Achados da Auditoria Inicial (Baseline)

1. **Segurança / Path Traversal (`src/viewer/sender.js`, `src/viewer/downloader.js`)**: `original.fileName` era repassado sem sanitização (permitindo caracteres de controle ou segmentos `../`).
2. **Vazamento de Listeners (`src/events/index.js`, `src/connection/Connection.js`)**: Reconexões anexavam listeners ao novo socket sem remover referências e timers de watchdog do socket anterior.
3. **Atualização Destrutiva (`src/updater/UpdateService.js`)**: Uso de `git reset --hard` diretamente sobre o diretório de trabalho sem verificar alterações locais do usuário.
4. **Painel Session Doctor (`session-doctor/src/server.mjs`, `config.mjs`)**: Bind padrão em `0.0.0.0` sem token de acesso, sem proteção CSRF/Host e expondo arquivos crus de sessão em `/api/download`.
5. **Módulos Stub / Incompletos**: `src/menu/index.js` (stub vazio), `src/notifications/index.js` (sem config/rate-limit), `src/terminal/theme.js` (apenas tema `default`), `src/plugins/PluginLoader.js` (sem manifesto, permissões ou ciclo `shutdown`/`diagnose`).
6. **Confiabilidade do Núcleo (`src/bootstrap.js`)**: Ausência de fila com limite de concorrência, circuit breaker, limpeza de temporários órfãos no boot e diferenciação entre erro recuperável e fatal.
