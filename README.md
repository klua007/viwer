<p align="center">

```
██╗   ██╗██╗███████╗██╗    ██╗███████╗██████╗
██║   ██║██║██╔════╝██║    ██║██╔════╝██╔══██╗
██║   ██║██║█████╗  ██║ █╗ ██║█████╗  ██████╔╝
╚██╗ ██╔╝██║██╔══╝  ██║███╗██║██╔══╝  ██╔══██╗
 ╚████╔╝ ██║███████╗╚███╔███╔╝███████╗██║  ██║
  ╚═══╝  ╚═╝╚══════╝ ╚══╝╚══╝ ╚══════╝╚═╝  ╚═╝
```

</p>

<h1 align="center">Viewer</h1>

<p align="center">
  Bot dedicado à <strong>recuperação de mídias em Visualização Única (View Once)</strong> do WhatsApp.<br/>
  Construído exclusivamente sobre <a href="https://github.com/Otakump4/boruto_vk7-baileys">boruto_vk7-baileys</a>.
</p>

---

## O que o Viewer faz

Quando o número conectado ao Viewer **responde** ou **reage** a uma mensagem
View Once, a mídia original é localizada, baixada e reenviada para o chat
privado do próprio número — **sem a propriedade View Once**, preservando
resolução, qualidade, legenda, duração, thumbnail, nome do arquivo, mimetype
e metadados disponíveis.

Dois métodos oficiais (nenhum outro):

| Método    | Gatilho                                                   |
| --------- | --------------------------------------------------------- |
| Responder | O número conectado responde uma mensagem View Once        |
| Reagir    | O número conectado reage (qualquer emoji) a uma View Once |

O comportamento é idêntico em conversas privadas e grupos.

### Mídias suportadas

Imagens, vídeos, áudios, documentos, stickers e GIFs — qualquer mídia
suportada pela biblioteca, detectada automaticamente (tipos futuros são
reenviados como documento, sem perda do arquivo).

## Requisitos

- **Node.js 22.19.0 ou superior** (recomendado: LTS 22 atualizado ou 24)
- **npm**
- **git** (necessário para o sistema oficial de atualização)
- Android/Termux, Linux ou similar
- WhatsApp Multi Device

## Instalação

```bash
# 1. Clonar o repositório oficial
git clone https://github.com/klua007/viwer.git viewer
cd viewer

# 2. Instalador automático (Linux / macOS / Termux)
./install.sh

# ou no Windows PowerShell:
.\install.ps1

# 3. (Opcional) ajustar perfil/tema/idioma
./setup.sh --profile=low-resource --theme=void-purple --lang=pt-BR

# 4. Executar
./start.sh
```

### Termux

```bash
pkg update && pkg install nodejs-lts git -y
git clone https://github.com/klua007/viwer.git viewer
cd viewer
./install.sh
./setup.sh --profile=low-resource
./start.sh
```

> O arquivo `.npmrc` do projeto já desativa scripts de instalação de
> terceiros (segurança de cadeia de suprimentos) — nada extra a configurar.

## Primeiro uso — Pairing Code

1. Execute `npm start`.
2. Informe seu número (DDI+DDD, somente dígitos) quando solicitado — ou
   preencha `connection.phoneNumber` no `viewer.config.json` antes.
3. O Viewer exibe o **código de pareamento** (ex.: `ABCD-1234`).
4. No celular: **WhatsApp → Configurações → Aparelhos conectados →
   Conectar com número de telefone** e digite o código.
5. Pronto: o Dashboard assume a tela.

A sessão fica em `session/` e **nunca** é perdida em atualizações.

## Dashboard

Terminal profissional com atualização automática: logo, versão, canal,
Node.js/Baileys/WhatsApp, plataforma, status da conexão, tempo de atividade,
CPU e RAM (com barras), mensagens processadas, mídias recuperadas, erros,
hora de início e logs recentes. Em saída não interativa (pipes), o painel é
desativado automaticamente e os logs fluem normalmente.

## Comandos

| Comando                 | Descrição                                                                                                       |
| ----------------------- | --------------------------------------------------------------------------------------------------------------- |
| `npm start`             | Executa o Viewer                                                                                                |
| `./update.sh`           | Atualização oficial (segura, incremental, com backup e rollback automático)                                     |
| `./update.sh --dry-run` | Simula a atualização sem aplicar                                                                                |
| `./doctor.sh`           | Diagnóstico completo do ambiente (com correções automáticas simples)                                            |
| `npm run config:check`  | Lista **qual** chave do `viewer.config.json` está ausente/inválida (só leitura)                                 |
| `npm run config:fix`    | Atualiza o `viewer.config.json` ao esquema atual, preservando suas escolhas (faz backup; `--dry-run` só mostra) |
| `npm test`              | Testes automatizados (node:test, sem dependências)                                                              |
| `npm run lint`          | ESLint                                                                                                          |
| `npm run format`        | Prettier                                                                                                        |

## Configuração

Toda a configuração fica em **`viewer.config.json`** (criado automaticamente
a partir de `viewer.config.sample.json`). Nenhuma configuração existe dentro
do código. Chaves ausentes ou inválidas recebem o valor padrão com aviso no
log — o Viewer nunca deixa de iniciar por configuração.

Destaques:

```jsonc
{
  "connection": {
    "phoneNumber": "", // número do pareamento (só dígitos)
    "customPairingCode": "", // código personalizado opcional (8 caracteres)
  },
  "features": {
    "recoverOnReply": true, // Método 1 — responder
    "recoverOnReaction": true, // Método 2 — reagir
  },
  "cache": { "maxEntries": 500, "ttlMinutes": 1440 },
  "logs": { "level": "info", "maxFileSizeMB": 5, "maxFiles": 5 },
  "update": { "channel": "stable" },
}
```

## Como funciona por dentro (resumo)

1. Toda View Once **recebida** é indexada num cache leve (chave da mensagem +
   chaves de mídia), com TTL e limite de memória.
2. Ao **responder** ou **reagir**, o Viewer localiza a mensagem original no
   cache (ou no conteúdo citado embutido, como reserva), confirma que é View
   Once e detecta o tipo da mídia.
3. A mídia é baixada **em streaming** para arquivo temporário (baixa memória),
   reenviada ao próprio número sem o atributo View Once e o arquivo é apagado.
4. Duplicidades são bloqueadas (mensagens já recuperadas ou em recuperação).
5. Mensagens expiradas, apagadas, corrompidas, sem mídia ou que não sejam
   View Once são ignoradas automaticamente — nenhuma exceção derruba o Viewer.

Arquitetura modular orientada a eventos, detalhes em
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Recursos do Viewer V2

- **Connection Engine V2**: máquina de 10 estados, Pairing Code + QR Code, backoff exponencial com jitter, inspeção de integridade (sem apagar sessões silenciosamente) e detecção de suspensão/flap.
- **Dashboard Terminal V3**: 6 temas (`VOID PURPLE`, `MATRIX GREEN`, `OCEAN BLUE`, `CRIMSON RED`, `MINIMAL WHITE`, `MONOCHROME`), fallback ASCII/sem cores e renderização diferencial com redução real de ~97,75% em bytes escritos no terminal (ver [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md)).
- **Menu V2 & Comandos**: `/menu`, `/status`, `/ping`, `/version`, `/help`, `/stats`, `/config`, `/health`, `/session`, `/plugins`, `/logs`, `/theme`, `/language`, `/backup`, `/about` (com bloqueio de terceiros no WhatsApp e confirmação explícita para ações destrutivas).
- **Plugin Engine V2**: manifesto com permissões declaradas, dependências e isolamento de falhas, acompanhado de 5 plugins oficiais em `plugins/`.
- **Supervisor & Serviço 24/7**: watchdog independente (`./viewerctl start|stop|status|health|logs|repair`), backoff exponencial, trava anti-duplicidade (`InstanceLock`) e suporte nativo a `termux-services` (`runit`) e `Termux:Boot` opcional.

## Sistema de atualização (Update Engine V3)

`./update.sh [--dry-run] [--channel=stable|beta|dev] [--force]` verifica a internet e integridade do repositório `origin`, exibe changelog e arquivos alterados, **cria backup** protegendo sessão, banco, configurações e plugins, aplica atualização incremental não-destrutiva, executa migrações e testes pós-update com **rollback automático** em caso de falha.

## Session Doctor PRO (subprojeto)

Ferramenta independente, em [`session-doctor/`](session-doctor/), para diagnosticar e recriar sessões com segurança (sem apagar credenciais silenciosamente). Vinculada por padrão a `127.0.0.1` com autenticação por token, proteção CSRF, modo `--diagnose-only`, histórico operacional e exportação de relatórios sanitizados.

```bash
cd session-doctor
npm install
npm start          # painel web autenticado em http://127.0.0.1:3000
```

| Comando                                           | Descrição                                                 |
| ------------------------------------------------- | --------------------------------------------------------- |
| `npm start`                                       | Painel web local com token + CSRF + SSE                   |
| `npm run doctor`                                  | Varre pastas de sessão e permissões                       |
| `npm run report -- --format json`                 | Exporta relatório sanitizado                              |
| `npm run pair -- --phone 5519999999999 --confirm` | Recria a sessão por código de pareamento                  |
| `npm run reset -- --confirm`                      | Move a sessão para a lixeira com confirmação explícita    |

## Documentação Complementar

- [`docs/SUPERVISOR.md`](docs/SUPERVISOR.md) — Supervisor independente, Watchdog, backoff e `./viewerctl`
- [`docs/TERMUX_AUTOSTART.md`](docs/TERMUX_AUTOSTART.md) — Serviço 24/7 no Termux (`runit`), `Termux:Boot` e bateria Android
- [`docs/RECOVERY.md`](docs/RECOVERY.md) — Categorias de falha, preservação de sessão e reparo seguro
- [`docs/MASTER_PROGRESS.md`](docs/MASTER_PROGRESS.md) — estado consolidado das 10 fases
- [`docs/ROADMAP.md`](docs/ROADMAP.md) — visão técnica e próximos passos
- [`docs/SECURITY.md`](docs/SECURITY.md) — garantias de privacidade e controles de acesso
- [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) — medições reproduzíveis (`npm run bench`)
- [`docs/CHANGELOG.md`](docs/CHANGELOG.md) — histórico de versões

## Solução de problemas

- **`./doctor.sh`** (`--diagnose-only`, `--fix`, `--json`, `--offline`) classifica verificações em `OK / WARNING / ERROR / CRITICAL`.
- Não pareou? Confira o número (DDI+DDD) e repita o processo.
- Sessão corrompida: use o **Session Doctor PRO** (`cd session-doctor && npm start`) para reset assistido e novo pareamento.

## Licença

[MIT](LICENSE)

### Biblioteca compartilhada
O Viewer e o Session Doctor utilizam a mesma instalação de `@lucasmod/boruto-vk7-baileys` 2.1.0 na raiz. Não instale outra variante dentro de `session-doctor`. Pare o Viewer antes de conectar o Doctor à mesma sessão.

### Mídias comuns autorizadas
A ponte de eventos processa apenas imagens e vídeos comuns enviados para sua própria conversa ou de chats privados cadastrados com consentimento prévio. Em `viewer.config.json`, configure `features.ordinaryMedia.enabled` e, se necessário, `features.ordinaryMedia.authorizedChats` (lista de JIDs consentidos, vazia por padrão). Os arquivos são salvos em `media.saveDir`. Mensagens de visualização única, temporárias, canais, grupos e sincronizações de histórico são ignorados. Os antigos gatilhos de recuperação protegida não estão conectados à ponte de eventos.
