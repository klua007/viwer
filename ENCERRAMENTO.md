# Encerramento (teardown) — Viewer / Session Doctor

Este guia é o procedimento para **desligar de vez** as sessões do bot. Ele não
religa nada e não cria novas sessões — se o objetivo é desativar o viewer e as
sessões `main` e `breach`, siga os passos.

## 1. Revogar as sessões no WhatsApp (obrigatório)

Apagar arquivos no servidor **não** desconecta sessões já autenticadas. No
celular do número que será desconectado:

1. WhatsApp → **Configurações** → **Aparelhos conectados**.
2. Para cada aparelho listado (viewer / session-doctor / dispositivos baileys):
   **Desconectar** — ou use **Desconectar todos os dispositivos**.
3. Confirme que os aparelhos sumiram da lista (este é o passo que encerra as
   sessões de verdade).

## 2. Limpar o host onde o bot rodava

Copie `teardown.sh` para o host (é standalone, sem dependências) e rode na
raiz da instalação:

```bash
chmod +x teardown.sh
./teardown.sh --dry-run      # mostra o que seria feito, sem alterar nada
./teardown.sh                # pede confirmação e executa
```

O script:

- para e remove os processos `viewer` / `session-doctor` / `baileys` (pm2 ou
  processos node soltos);
- apaga `auth_info_baileys/`, `baileys_auth/`, `creds.json`, `*.creds.json`,
  `store.json`, `session.zip`, `.trash/`, `.env` e `viewer.config.json`
  (o arquivo que guarda o número);
- avisa se houver credencial **trackeada no git** (não altera; orient sobre
  `git rm --cached` e rewrite de histórico);
- recusa alvos como `/` ou o home inteiro.

## 3. Limpeza no GitHub

- Fechar o PR #1 (`arena/01a0b53f-viwer`) — redundante em relação ao PR #2.
- Decidir o destino do PR #2 e das branches `arena/*` (fechar, ou apagar as
  branches depois do fechamento).
- Se qualquer credencial entrou no histórico do git, o repositório é público:
  rotacione as credenciais e considere `git filter-repo`.

## 4. O que este procedimento não faz

- Não re-cria nem re-pareia sessões do bot.
- Não "migra" o viewer para outro número. Religar a operação de recuperação de
  mídias view-once em um número novo não faz parte deste encerramento.
