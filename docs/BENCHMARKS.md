# Viewer V2 — Benchmarks Reproduzíveis

Executado com `npm run bench` (`scripts/benchmark.js`). Todos os valores abaixo são medições reais do ambiente atual (nenhum número estimado ou inventado).

## Ambiente de Referência

- **Node.js**: `v22.22.3`
- **Plataforma**: `linux/x64` (2 vCPUs)
- **Data da coleta**: 2026-11-30

## Resultados Medidos

| Benchmark | Medição Real | Observações |
| --- | --- | --- |
| Memória RSS final (`process.memoryUsage().rss`) | `67.17 MB` (delta `+15.46 MB`) | Processo Node.js após carga de Core V2 + Cache + DB V2 + Dashboard V3 |
| Heap utilizado (`heapUsed`) | `7.72 MB` | Baixa pegada de memória para execução contínua no Termux |
| `MessageCache` (10.000 `set` + 500 `lookup`) | `12.20 ms` | Evicção O(1) via `Map` + TTL |
| `TaskQueue` (200 tarefas com concorrência = 4) | `1.97 ms` | Sem bloqueio de event loop |
| `Database V2` (500 `set` + `flush` atômico + SHA-256) | `1.40 ms` | Integridade `ok = true` |
| `Dashboard V3` — 1º quadro completo | `4.677 bytes` | Renderização inicial completa |
| `Dashboard V3` — 100 quadros diferenciais consecutivos | `10.509 bytes` (`105,1 bytes/quadro`, `37.68 ms` total) | Redução real de **97,75%** em I/O de terminal por quadro (`~0,38 ms/render`) |

## Recomendações para Termux / Dispositivos com Baixa RAM

- Ative o perfil `low-resource` via `./setup.sh --profile=low-resource`:
  - `media.maxConcurrent: 1`
  - `cache.maxEntries: 200`
  - `dashboard.refreshMs: 3000`
  - `database.saveIntervalMs: 45000`
- Use tema `monochrome` ou defina `VIEWER_ASCII=1` / `NO_COLOR=1` em terminais minimalistas.
