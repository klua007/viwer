# Pesquisa upstream — 14/12/2026

## Escopo
Conexão autorizada, eventos, autenticação e mídias comuns. Não inclui contornar controles de visualização única, expiração ou privacidade.

| Projeto | Branch / commit observado | Data UTC | Avaliação |
|---|---|---|---|
| [WhiskeySockets/Baileys](https://github.com/WhiskeySockets/Baileys) | master / 59987a5a191aabfc96eb4dbd9789721478d84d1a | 2026-12-14 | Candidato prioritário; documentação de migração 7.2.x e publicação npm ativa. |
| [Otakump4/boruto_vk7-baileys](https://github.com/Otakump4/boruto_vk7-baileys) | main / 91cd43c295fba2b2523dfb61769cf91317ed3f2b | 2025-10-09 | Repositório MIT citado pelo adaptador; atividade inferior ao upstream. |
| [Itsukichann/Baileys](https://github.com/Itsukichann/Baileys) | master / b9dfbbae1328a20d62311d4521d35ff39e017557 | 2026-12-06 | MIT; alternativa a avaliar, não presumir compatibilidade. |
| [borutovk7/baileys](https://github.com/borutovk7/baileys) | não acessível na consulta | — | Fork do Session Doctor; não assumir atualização. |
| [WPPConnect](https://github.com/wppconnect-team/wppconnect) | master / 5bcf056b559f3f5f0a0110e13984b7b1b5827437 | 2026-12-14 | Arquitetura baseada em navegador/Puppeteer, maior custo potencial no Termux. |
| [whatsapp-web.js](https://github.com/wwebjs/whatsapp-web.js) | main (documentação de tipos consultada) | não confirmada | Eventos de autenticação, desconexão e mensagens; depende de navegador. |

Referências: [npm Baileys](https://www.npmjs.com/package/@whiskeysockets/baileys), [migração v7.2](https://baileys.wiki/migration/v7-2-0), [troubleshooting](https://github.com/WhiskeySockets/docs/blob/main/advanced/troubleshooting.mdx), [tipos whatsapp-web.js](https://github.com/wwebjs/whatsapp-web.js/blob/main/index.d.ts).

## Estado interno
Base 4dbd904, branch arena/3aef9bfd-viwer. main contém apenas README; arena/3e5dd779-viwer está 13 commits atrás da base; arena/01a0b53f-viwer contém o Viewer inicial, arena/01a0e0cb-viwer o Doctor inicial, arena/4201de77-viwer o teardown separado. Não integrar teardown automático.

Lockfiles da base: @lucasmod/boruto-vk7-baileys 2.1.0, @boruto_vk7/baileys 1.0.28-rc14-eduh.0 e alias @itsukichan/libsignal-node 1.0.1.

Decisão: não substituir dependências de conexão sem gerar lockfiles reproduzíveis e testar API ESM, credenciais, QR, reconexão e Android ARM64 em conta de teste autorizada. As versões npm atuais exatas dos forks não foram verificadas integralmente. Nenhum código de terceiros foi copiado. A falha de pareamento em produção ainda não foi reproduzida.

## Entrega incremental
Este PR corrige a seleção de canais, valida a origem Git, impede sobrescrita de histórico divergente e exclusão emergencial de sessão, inclui authMode na configuração e adiciona testes de regressão. Não é uma versão 3.0.0 concluída. Pare o Supervisor e o Viewer antes de atualizar. Use ./update.sh --dry-run. Se a validação falhar, confira o estado do Git e reinstale dependências com npm ci. Não publique main antes de validar o PR.

## Resultado de CI da etapa 1 (14/12/2026)
Execução [49325934061](https://github.com/klua007/viwer/actions/runs/49325934061), commit e249f93: npm ci, config:check, testes, lint e Session Doctor passaram em Node 22 e 24. O npm audit da raiz falhou com 20 vulnerabilidades (12 moderadas, 6 altas, 2 críticas). O audit separado do Doctor foi pulado nessa execução; o workflow foi ajustado para executá-lo independentemente. O fork atual traz dependências transitivas afetadas (incluindo protobufjs e ws); não suprimir auditorias ou forçar atualizações incompatíveis. A release permanece bloqueada até tratamento e nova validação.

## Triagem de segurança — 14/12/2026
O segundo CI confirmou falha de audit nos dois componentes. Viewer: 20 vulnerabilidades (2 críticas, 6 altas, 12 moderadas). Session Doctor: 4 (3 altas, 1 moderada: body-parser, qs, sharp, ws), com correção indicada pelo npm. O painel agora verifica autenticação/CSRF antes de ler JSON e rejeita requisições comprimidas, mitigação adicional para a superfície do body-parser, não substitui a atualização. A resolução dos lockfiles ocorre em CI sem scripts de instalação nem alterações automáticas nas branches; o registro npm não estava acessível no ambiente local. Não usar npm audit fix --force e não considerar o fork criptográfico legado corrigido sem atualização e testes de compatibilidade.

## Atualização de lockfiles (14/12/2026)
A execução [49327202098](https://github.com/klua007/viwer/actions/runs/49327202098) resolveu versões compatíveis com npm audit fix sem --force e sem scripts de instalação. Lockfiles atualizados: cross-spawn 7.1.2, follow-redirects 1.16.3, ws 8.23.2 nos componentes aplicáveis, body-parser 2.4.0, qs 6.17.2, sharp 0.35.6 e binários opcionais correspondentes no Doctor. O audit de lockfile candidato resultou em zero vulnerabilidades no Doctor e 17 no Viewer (12 moderadas, 4 altas, 1 crítica). A vulnerabilidade crítica restante decorre de protobufjs 6.8.8 fixado pelo libsignal legado; as demais envolvem dependências transitivas do fork antigo. Não impor versão major incompatível em criptografia. Requer substituição das dependências legadas em migração independente e novos testes. O CI dos lockfiles efetivamente commitados deve confirmar instalação e testes; a release continua bloqueada.

## Estabilidade e consumo
CI [49327580804](https://github.com/klua007/viwer/actions/runs/49327580804): instalações, configuração, testes e lint passaram em Node 22/24; Session Doctor passou audit; Viewer segue bloqueado pelas vulnerabilidades transitivas residuais. Supervisor: backoff mantém o processo ativo sem filho, heartbeats de PID diferente não são considerados e logs repetidos são reduzidos. Dashboard desativado ou sem terminal não registra listeners. Updater distingue hotfixes com mesma versão por ancestralidade Git, atualiza dependências do Doctor e executa suas suítes, reinstala dependências após rollback. Novos testes ainda sujeitos ao CI; sem garantia de consumo em aparelho real, conexão WhatsApp ou correção de dependências antigas.

## Correção crítica de protobufjs
O job security-candidate da execução [49328897848](https://github.com/klua007/viwer/actions/runs/49328897848) testou o override exato protobufjs 7.6.6, removendo as cópias transitivas antigas 6.8.8. Instalação, lint, configuração e testes dos dois componentes passaram em Node 24. O audit candidato registrou 15 vulnerabilidades (12 moderadas, 3 altas, nenhuma crítica); ainda não passou integralmente. O override cruza versão major de dependência legada: testes offline não provam compatibilidade criptográfica ou de sessões reais. Não publicar como estável antes dessa validação e da correção das dependências remanescentes. Não houve atualização dos mecanismos de acesso a mídias protegidas.

## Atualizações transitivas adicionais
O job remaining-security-candidate da execução [49329596340](https://github.com/klua007/viwer/actions/runs/49329596340) resolveu e testou music-metadata 13.5.1, css-what 8.1.0 e minimatch 11.0.13 (escopo typescript-estree), preservando protobufjs 7.6.6. Instalação, configuração, lint e testes offline passaram em Node 24. O audit candidato caiu de 15 para 2 ocorrências altas, ambas associadas ao link-preview-js e ao fork legado dependente. O registro reportou ausência de correção automática. Os overrides cruzam versões major; a matriz dos arquivos commitados, compatibilidade funcional e Android ainda precisam ser verificados. Não mascarar audit nem publicar como estável enquanto houver alertas. Não foram alterados mecanismos de acesso a mídias protegidas.

## Candidato sem alertas npm
A execução [49330142105](https://github.com/klua007/viwer/actions/runs/49330142105), job link-preview-security-candidate, validou link-preview-js 6.0.1 e undici 8.14.1. npm ci, configuração, testes, lint e npm audit passaram em Node 24; audit reportou 0 vulnerabilidades conhecidas, e o Session Doctor também instalou sem alertas. O requisito de runtime passa a Node >=22.19.0 (preferir LTS 22 atualizado ou 24) por exigência de undici. O CI normal dos arquivos finais precisa confirmar a matriz Node 22/24. Overrides de versão major exigem validação funcional real autorizada e no Termux; zero alertas npm não equivale a segurança absoluta. Não publicar a versão estável nem modificar sessões antes desses testes. Nenhum mecanismo de acesso a mídia protegida foi alterado.

## Biblioteca compartilhada
O Session Doctor agora utiliza o adaptador do Viewer para carregar @lucasmod/boruto-vk7-baileys 2.1.0 instalado na raiz. Removida a dependência direta @boruto_vk7/baileys e sua árvore exclusiva do lockfile do Doctor; mantidos os utilitários web/diagnóstico. Instalar a raiz antes do Doctor. O lockfile foi reduzido de 194 para 115 entradas, sujeito à confirmação por npm ci e audit no CI. Sem alterações no fluxo de mídia nem na sessão em disco. A conexão real do Doctor ainda requer validação com uma conta autorizada, com o Viewer parado.

## Integração de mídias comuns autorizadas
A ponte de eventos não chama mais a indexação nem os gatilhos legados de recuperação de View Once, inclusive canais e reações. Processa lotes novos notify e permite apenas imagens/vídeos diretos da própria conversa ou chats privados incluídos explicitamente em features.ordinaryMedia.authorizedChats com consentimento prévio. Reutiliza o download temporário e a validação SHA-256, com timeout, fila limitada e limpeza em falha. Reenvio limitado a mídia comum autorizada. Configurações legadas não reativam a captura protegida. Testes offline adicionados; conexão real ainda precisa ser validada.
