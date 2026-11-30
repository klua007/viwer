# Política e Garantias de Segurança — Viewer V2

## Garantias Estruturais

1. **Privacidade WhatsApp**:
   - Mídias View Once só são recuperadas para o chat privado do próprio número conectado (`selfJid`) mediante gatilho autorizado (`reply`, `reaction` do próprio número ou canal configurado).
   - Nenhuma funcionalidade contorna proteções de mídias expiradas, apagadas ou revogadas.
2. **Proteção de Credenciais & Logs**:
   - Sessões (`session/creds.json`), bancos (`data/`) e `viewer.config.json` são ignorados no Git e recebem permissões restritas (`0700`/`0600`) quando suportado pelo SO.
   - `Logger V2` (`sanitizeLogText`) e `Session Doctor PRO` (`maskIdentifier`, `sanitizeLogMessage`) mascaram automaticamente tokens, códigos de pareamento, chaves criptográficas e números completos.
   - Sessões inválidas ou corrompidas **nunca** são apagadas silenciosamente.
3. **Controle de Acesso (Menu & Session Doctor PRO)**:
   - Comandos via WhatsApp exigem `fromMe === true` (ou presença explícita em `menu.adminJids`); terceiros são bloqueados.
   - Ações destrutivas exigem token de confirmação explícito.
   - Session Doctor PRO vincula-se exclusivamente a `127.0.0.1` por padrão, exige token criptográfico (`X-Doctor-Token`) e valida `Origin`/`Referer` + `X-CSRF-Token`.
4. **Integridade de Mídia & Plugins**:
   - `sender.js` sanitiza `fileName` contra path traversal e valida `mimetype`.
   - `PluginLoader V2` isola falhas, bloqueia travessia de diretório, restringe capacidades às permissões declaradas no manifesto e não realiza instalação remota automática.
   - `UpdateService V3` valida o repositório `origin` esperado, cria backup protegendo dados do usuário e nunca usa `git push --force`.
