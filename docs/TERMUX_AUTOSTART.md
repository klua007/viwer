# Termux 24/7 & Inicialização Automática (Autostart)

Este guia descreve como executar o Viewer V2 como serviço persistente no Android/Termux usando `termux-services` (`runit`) e, opcionalmente, `Termux:Boot`.

## 1. Instalação do `termux-services` (runit)

No Termux:

```bash
pkg update && pkg install -y termux-services
```

> Importante: após instalar `termux-services`, feche completamente e reabra o app Termux para que o daemon `runsvdir` seja iniciado.

Instale o serviço do Viewer:

```bash
./viewerctl install-service
```

Estrutura criada em `$PREFIX/var/service/viewer/`:
- `$PREFIX/var/service/viewer/run` → executa `node scripts/supervisor.js --service`
- `$PREFIX/var/service/viewer/log/run` → grava logs via `svlogd -tt`

Gerenciamento direto:

```bash
sv up viewer
sv down viewer
sv status viewer
# ou via CLI oficial:
./viewerctl start
./viewerctl status
./viewerctl stop
```

## 2. Autostart após reinicialização do celular (`Termux:Boot`)

Por segurança e controle do usuário, o autostart vem **desativado por padrão** (`supervisor.autoStart: false`).

Para habilitar:
1. Instale o aplicativo complementar **Termux:Boot** (F-Droid) e abra-o uma vez para conceder permissão.
2. Execute no diretório do projeto:

```bash
./viewerctl enable
```

Isso grava `~/.termux/boot/viewer-start.sh` e define `supervisor.autoStart = true`. Para desativar a qualquer momento:

```bash
./viewerctl disable
```

## 3. Wake Lock e Otimização de Bateria do Android

- `supervisor.wakeLock` vem como `false` por padrão. Para solicitar `termux-wake-lock` automaticamente ao iniciar o Supervisor no Termux, ajuste `"wakeLock": true` em `viewer.config.json`.
- Em **Configurações do Android → Apps → Termux → Bateria**, selecione **Sem restrições (Unrestricted)**.
- **Aviso realista:** mesmo com `termux-services` e `wakeLock`, fabricantes Android (MIUI/HyperOS, OneUI, ColorOS) podem encerrar processos em segundo plano sob restrição agressiva de RAM ou modo Doze extremo. O Supervisor reduz falhas e retoma rapidamente quando o ambiente retorna, mas nenhum app sem privilégio de sistema pode garantir imunidade absoluta contra force-stop do sistema operacional.

Execute `./viewerctl health` para inspecionar alertas de bateria e status do serviço no seu aparelho.
