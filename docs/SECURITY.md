# Política e Auditoria de Segurança — Viewer V2

## Princípios de Segurança e Privacidade

1. **Privacidade by Design**
   - O Viewer nunca coleta, exibe ou registra IP, localização, GPS, MAC, IMEI, número de série, identificadores de hardware ou conteúdo privado de conversas.
   - Logs passam por sanitização automática (redação de tokens, chaves de sessão, códigos de pareamento e números completos de telefone).
   - O Viewer respeita as restrições do protocolo: mídias expiradas ou apagadas não são recuperadas por contorno de protocolo; a recuperação ocorre apenas mediante ação autorizada do número conectado (ou canais públicos quando habilitado).

2. **Proteção de Credenciais e Arquivos**
   - Diretórios sensíveis (`session/`, `backups/`, `data/`, `logs/`) recebem permissões restritas quando suportado pelo sistema (`0700`/`0600`).
   - `.npmrc` mantém `ignore-scripts=true` para mitigar ataques de cadeia de suprimentos na instalação de dependências.

3. **Validação de Entradas e Prevenção de Path Traversal**
   - Nomes de arquivos recebidos de mensagens externas (`fileName`) são estritamente sanitizados (remoção de `/`, `\`, `..`, caracteres de controle e truncamento seguro).
   - Mimetypes são validados contra caracteres inválidos antes de uso em downloads e envios.
   - Comandos administrativos no menu exigem autoria autorizada (`fromMe` ou lista explícita de administradores) e confirmação explícita para ações destrutivas.

4. **Segurança do Painel Local (Session Doctor PRO)**
   - Escuta em `127.0.0.1` (localhost) por padrão.
   - Exige token de autenticação em rotas administrativas e proteção contra CSRF (`Origin`/`Referer` + token).
   - Relatórios exportados passam por sanitização de credenciais e chaves privadas.

5. **Segurança de Plugins**
   - Nenhum plugin remoto é baixado ou executado automaticamente.
   - Plugins declaram permissões no manifesto (`stats:read`, `logs:read`, `health:read`, `theme:register`, `notifications:read`, `events:subscribe`).
   - Plugins não confiáveis não recebem acesso direto ao socket WhatsApp, credenciais de sessão (`session/`) ou sistema de arquivos arbitrário.

6. **Patches Reprodutíveis do Adaptador Baileys**
   - O adaptador centralizado `src/lib/baileys.js` aplica patches idempotentes em `@lucasmod/boruto-vk7-baileys` em tempo de inicialização via `src/lib/baileys-patches.js` (código versionado e auditado em `test/baileys-patches.test.js`), garantindo reprodutibilidade após `npm ci`.

## Relato de Vulnerabilidades

Caso encontre uma falha de segurança, registre no repositório oficial sem expor credenciais ou dados de usuários.
