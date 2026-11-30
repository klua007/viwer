# Viewer V2 — Roadmap Técnico

## Concluído na Série V2 (`2.0.0`)

- **Core V2**: Ciclo de vida em estágios (`LifecycleManager`), contenção centralizada de falhas (`ErrorHandler`), fila limitada com `AbortController` (`TaskQueue`), disjuntor (`CircuitBreaker`) e barramento resiliente (`EventBus`).
- **Connection Engine V2**: 10 estados formais, Pairing Code + QR Code, reconexão com backoff exponencial + jitter, detecção de suspensão/flap e proteção contra sockets duplicados.
- **Media Engine V2**: Streaming com limite de tamanho, verificação SHA-256, sanitização de `fileName` e `mimetype`, eventos de progresso e limpeza de temporários órfãos.
- **Dashboard Terminal V3**: 6 temas (`VOID PURPLE`, `MATRIX GREEN`, `OCEAN BLUE`, `CRIMSON RED`, `MINIMAL WHITE`, `MONOCHROME`), fallback ASCII/NO_COLOR e renderização diferencial com baixo consumo de CPU.
- **Menu & Plugins V2**: 15 comandos com autorização estrita e confirmação de ações destrutivas; Plugin Engine V2 com manifesto, permissões escopadas, dependências e 5 plugins prontos.
- **Subsistemas V2**: Config com perfis e migração v1→v2, Banco com checksum e compactação, Logger sanitizado (`TRACE`..`FATAL`), Notificações com rate limit e Stats diárias/semanais/mensais.
- **Session Doctor PRO + Doctor V3 + Update V3**: Diagnóstico local autenticado, separação entre diagnóstico e correção segura reversível, atualização incremental com rollback automático e instaladores multiplataforma.

## Próximos Ciclos (Pós-V2.0)

- Suporte opcional a webhooks assinados para eventos de monitoramento externo.
- Exportação de estatísticas agregadas em CSV/JSON via comando `/stats export`.
- Testes de stress prolongado em dispositivos Android/Termux reais.
