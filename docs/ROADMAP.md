# Viewer V2 — Roadmap Técnico

## V2.0 — Evolução Profissional, Modular e Segura

### 1. Núcleo e Confiabilidade (Core V2)
- Gerenciador formal de ciclo de vida (`LifecycleManager`) com inicialização por etapas e encerramento seguro.
- Fila de tarefas assíncronas (`TaskQueue`) com limite de concorrência, cancelamento via `AbortController` e timeouts configuráveis.
- `CircuitBreaker` para operações externas (download, envio, rede).
- Tratamento centralizado de erros distinguindo falhas recuperáveis de erros fatais.

### 2. Conexão e Sessões (Connection Engine V2)
- Máquina de estados formal: `INITIALIZING`, `CONNECTING`, `PAIRING`, `CONNECTED`, `RECONNECTING`, `DISCONNECTED`, `SESSION_INVALID`, `AUTHENTICATION_REQUIRED`, `ERROR`, `STOPPED`.
- Suporte a Pairing Code e QR Code (quando configurado).
- Backoff exponencial com jitter, proteção contra sockets duplicados, limpeza de timers/listeners e detecção de suspensão do dispositivo.

### 3. Session Doctor PRO
- Servidor local seguro em `127.0.0.1` por padrão, token de sessão e proteção contra CSRF.
- Modo somente diagnóstico, histórico operacional, verificação de permissões e exportação de relatório sanitizado.

### 4. Mídia (Media Engine V2)
- Streaming com cancelamento, validação de mimetype, sanitização de nome de arquivo, verificação SHA-256, limpeza automática de temporários órfãos e preservação de restrições de privacidade.

### 5. Interface Terminal V3 e Menu
- 6 temas (`void-purple`, `matrix-green`, `ocean-blue`, `crimson-red`, `minimal-white`, `monochrome`), atualização diferencial sem cintilação e fallback ASCII/sem-cor.
- Menu interativo (terminal + WhatsApp restrito a administradores) com `/menu`, `/status`, `/ping`, `/version`, `/help`, `/stats`, `/config`, `/health`, `/session`, `/plugins`, `/logs`, `/theme`, `/language`, `/backup`, `/about`.

### 6. Ecossistema (Plugins V2, Config V2, DB V2, Logger, Notificações, Stats, Update V3, Doctor V3)
- API versionada de plugins com manifesto, permissões declaradas e 5 plugins de exemplo.
- Perfis de configuração (`LOW_RESOURCE`, `BALANCED`, `PERFORMANCE`, `DEBUG`) e migrações automáticas.
- Banco JSON atômico com lock de concorrência, schema versionado, checksum, compactação e retenção.
- Logger estruturado com 7 níveis (`TRACE` a `FATAL`), rotação e redação automática de dados sensíveis.
- Atualizador seguro com changelog, canais configuráveis, validação de integridade, histórico e rollback não-destrutivo.
- Diagnóstico completo com níveis `OK`, `WARNING`, `ERROR`, `CRITICAL` e saída JSON/texto sanitizada.
