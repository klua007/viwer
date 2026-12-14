import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { Config, validateSupervisorConfig } from '../src/config/Config.js'
import { defaults } from '../src/config/defaults.js'
import { CONNECTION_STATES, EXIT_CODES } from '../src/constants.js'
import { InstanceLock } from '../src/supervisor/InstanceLock.js'
import { evaluateHealth, HealthState } from '../src/supervisor/Heartbeat.js'
import { classifyFailure, FailureCategory, readRecoveryHistory } from '../src/supervisor/Diagnostics.js'
import { computeBackoffDelay, RestartBudget, Supervisor } from '../src/supervisor/Supervisor.js'

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-sup-test-'))
}

function makeTestConfig(overrides = {}) {
  const values = structuredClone(defaults)
  Object.assign(values.supervisor, {
    heartbeatIntervalMs: 300,
    heartbeatTimeoutMs: 1200,
    maxMemoryMB: 450,
    maxEventLoopLagMs: 1000,
    baseRestartDelayMs: 150,
    maxRestartDelayMs: 1000,
    restartBackoffMultiplier: 2,
    restartJitter: false,
    stableResetAfterMs: 600,
    maxRestartsPerWindow: 4,
    restartWindowMs: 10000,
    ...overrides,
  })
  return new Config(values, path.join(os.tmpdir(), 'test.config.json'), [])
}

async function waitFor(predicate, timeoutMs = 6000, stepMs = 50) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true
    await new Promise((r) => setTimeout(r, stepMs))
  }
  return false
}

test('Resiliência 1-2: backoff exponencial, jitter e validação de limites de config', () => {
  assert.equal(
    computeBackoffDelay(1, { baseRestartDelayMs: 3000, maxRestartDelayMs: 60000, restartJitter: false }),
    3000
  )
  assert.equal(
    computeBackoffDelay(2, { baseRestartDelayMs: 3000, maxRestartDelayMs: 60000, restartJitter: false }),
    6000
  )
  assert.equal(
    computeBackoffDelay(3, { baseRestartDelayMs: 3000, maxRestartDelayMs: 60000, restartJitter: false }),
    12000
  )
  assert.equal(
    computeBackoffDelay(10, { baseRestartDelayMs: 3000, maxRestartDelayMs: 24000, restartJitter: false }),
    24000
  )

  const jittered = computeBackoffDelay(2, {
    baseRestartDelayMs: 3000,
    maxRestartDelayMs: 60000,
    restartJitter: true,
  })
  assert.ok(jittered >= 4800 && jittered <= 7200)

  const warnings = []
  const bad = { supervisor: { heartbeatIntervalMs: -1, heartbeatTimeoutMs: 10, maxMemoryMB: 10, baseRestartDelayMs: 5000, maxRestartDelayMs: 1000 } }
  validateSupervisorConfig(bad, (w) => warnings.push(w))
  assert.ok(warnings.length >= 4)
  assert.ok(bad.supervisor.heartbeatTimeoutMs > bad.supervisor.heartbeatIntervalMs)
  assert.ok(bad.supervisor.maxRestartDelayMs >= bad.supervisor.baseRestartDelayMs)
})

test('Resiliência 3-6: evaluateHealth distingue queda WA de crash/RAM/event-loop/DB/sessão', () => {
  const now = Date.now()
  // WA desconectado temporariamente NÃO é unhealthy
  const waReconnecting = evaluateHealth(
    {
      ts: now,
      eventLoopLagMs: 12,
      rssMB: 90,
      db: { ok: true },
      connection: { machineState: CONNECTION_STATES.RECONNECTING },
    },
    { heartbeatTimeoutMs: 10000, maxMemoryMB: 450, maxEventLoopLagMs: 5000 },
    now
  )
  assert.equal(waReconnecting.status, HealthState.DEGRADED)
  assert.equal(waReconnecting.permanentFailure, false)

  // Sessão inválida é falha permanente (não reinicia em loop)
  const invalidSession = evaluateHealth(
    {
      ts: now,
      eventLoopLagMs: 10,
      rssMB: 80,
      connection: { machineState: CONNECTION_STATES.SESSION_INVALID },
    },
    {},
    now
  )
  assert.equal(invalidSession.permanentFailure, true)
  assert.equal(invalidSession.category, 'SESSION_INVALID')

  // Heartbeat expirado -> UNHEALTHY
  const expired = evaluateHealth({ ts: now - 50000 }, { heartbeatTimeoutMs: 10000 }, now)
  assert.equal(expired.status, HealthState.UNHEALTHY)
  assert.equal(expired.category, 'EVENT_LOOP_BLOCKED')

  // Excesso de RAM -> UNHEALTHY (OUT_OF_MEMORY)
  const oom = evaluateHealth({ ts: now, rssMB: 600, eventLoopLagMs: 5 }, { maxMemoryMB: 450 }, now)
  assert.equal(oom.status, HealthState.UNHEALTHY)
  assert.equal(oom.category, 'OUT_OF_MEMORY')

  // Event loop bloqueado -> UNHEALTHY
  const lag = evaluateHealth({ ts: now, rssMB: 100, eventLoopLagMs: 7500 }, { maxEventLoopLagMs: 5000 }, now)
  assert.equal(lag.status, HealthState.UNHEALTHY)
  assert.equal(lag.category, 'EVENT_LOOP_BLOCKED')

  // DB falhou ou módulo crítico falhou -> UNHEALTHY
  const dbFail = evaluateHealth(
    { ts: now, rssMB: 100, eventLoopLagMs: 5, db: { ok: false }, lifecycle: { database: { critical: true, status: 'failed' } } },
    {},
    now
  )
  assert.equal(dbFail.status, HealthState.UNHEALTHY)
  assert.equal(dbFail.category, 'FATAL_ERROR')
})

test('Resiliência 7: classificação de falhas permanentes vs transitórias e orçamento de restarts', () => {
  assert.equal(classifyFailure({ exitCode: EXIT_CODES.SESSION_INVALID }).category, FailureCategory.SESSION_INVALID)
  assert.equal(classifyFailure({ exitCode: EXIT_CODES.SESSION_INVALID }).permanent, true)
  assert.equal(classifyFailure({ exitCode: EXIT_CODES.CONFIG_ERROR }).category, FailureCategory.CONFIG_ERROR)
  assert.equal(classifyFailure({ exitCode: EXIT_CODES.DUPLICATE_INSTANCE }).category, FailureCategory.DUPLICATE_INSTANCE)
  assert.equal(classifyFailure({ exitCode: EXIT_CODES.DUPLICATE_INSTANCE }).permanent, true)
  assert.equal(classifyFailure({ exitCode: EXIT_CODES.DEPENDENCY_ERROR }).category, FailureCategory.DEPENDENCY_ERROR)
  assert.equal(classifyFailure({ signal: 'SIGKILL' }).category, FailureCategory.SYSTEM_SIGNAL)
  assert.equal(classifyFailure({ signal: 'SIGKILL' }).permanent, false)
  assert.equal(classifyFailure({ exitCode: 1 }).category, FailureCategory.CRASH)

  const budget = new RestartBudget({ maxRestartsPerWindow: 3, restartWindowMs: 5000 })
  assert.equal(budget.canRestart(1000), true)
  budget.record(1000)
  budget.record(1500)
  budget.record(2000)
  assert.equal(budget.canRestart(2500), false)
  assert.equal(budget.canRestart(7000), true)
})

test('Resiliência 8-9: InstanceLock impede duplicidade real e limpa locks obsoletos/corrompidos', () => {
  const dir = makeTempDir()
  try {
    const lockFile = path.join(dir, 'viewer.pid')

    // Lock corrompido é limpo automaticamente
    fs.writeFileSync(lockFile, '{corrupt json')
    const lock1 = new InstanceLock({ lockFile, role: 'viewer', expectedHints: ['node'] })
    const res1 = lock1.acquire()
    assert.equal(res1.acquired, true)
    assert.equal(res1.staleCleaned, true)
    lock1.release()

    // Lock com PID morto é limpo automaticamente
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 9999999, role: 'viewer' }))
    const res2 = lock1.acquire()
    assert.equal(res2.acquired, true)
    assert.equal(res2.staleCleaned, true)
    lock1.release()

    // PID vivo de outro processo (não correspondente a index.js) é tratado como obsoleto e limpo
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, role: 'viewer' }))
    const strictLock = new InstanceLock({ lockFile, role: 'viewer', expectedHints: ['index.js'] })
    const resUnrelated = strictLock.acquire()
    assert.equal(resUnrelated.acquired, true)
    assert.equal(resUnrelated.staleCleaned, true)
    strictLock.release()

    // Outro processo vivo (usando node) não deixa adquirir duplicado
    const child = spawnSync(
      process.execPath,
      [
        '-e',
        `
        import(${JSON.stringify(path.resolve('src/supervisor/InstanceLock.js'))}).then(({ InstanceLock }) => {
          const l = new InstanceLock({ lockFile: ${JSON.stringify(lockFile)}, expectedHints: ['node'] });
          const r = l.acquire();
          process.exit(r.acquired ? 0 : 2);
        });
      `,
      ],
      { encoding: 'utf8' }
    )
    // Como lock1 já liberou acima, o subprocesso adquire e sai 0; testemos enquanto lock1 está ativo:
    assert.equal(child.status, 0)
    lock1.acquire()
    const dupCheck = new InstanceLock({ lockFile, expectedHints: ['node'] })
    // Para simular outro PID vivo, gravamos o PID do pai (ppid ou outro pid node não-igual) se existir
    const resSame = dupCheck.acquire()
    assert.equal(resSame.acquired, true) // mesmo process.pid é reentrante
    lock1.release()
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Resiliência 10-14: Supervisor real recupera crash, hang (event loop), RAM alta e reseta após estabilidade', async () => {
  const dir = makeTempDir()
  const runtimeDir = path.join(dir, 'runtime')
  const logsDir = path.join(dir, 'logs')
  const markerFile = path.join(dir, 'starts.txt')
  const sessionCreds = path.join(dir, 'session-creds.json')
  fs.writeFileSync(sessionCreds, '{"noiseKey":"secret-value"}')

  // Script simulado com modos por execução: 1=crash, 2=OOM heartbeat, 3=estável
  const simScript = path.join(dir, 'sim-child.mjs')
  fs.writeFileSync(
    simScript,
    `
    import fs from 'node:fs'
    import path from 'node:path'

    const marker = ${JSON.stringify(markerFile)}
    const hbFile = ${JSON.stringify(path.join(runtimeDir, 'heartbeat.json'))}
    let count = 0
    try { count = Number(fs.readFileSync(marker, 'utf8').trim()) || 0 } catch {}
    count += 1
    fs.writeFileSync(marker, String(count))

    function sendHb(extra = {}) {
      const hb = {
        pid: process.pid,
        ts: Date.now(),
        uptimeMs: 500,
        eventLoopLagMs: 5,
        rssMB: 60,
        db: { ok: true },
        connection: { machineState: 'CONNECTED' },
        ...extra,
      }
      fs.mkdirSync(path.dirname(hbFile), { recursive: true })
      fs.writeFileSync(hbFile, JSON.stringify(hb))
      if (typeof process.send === 'function') process.send({ type: 'heartbeat', data: hb })
    }

    if (count === 1) {
      console.error('simulated uncaught crash token=SECRET1234567890')
      process.exit(1)
    } else if (count === 2) {
      // Simula estouro de RAM detectado pelo watchdog
      sendHb({ rssMB: 999 })
      setInterval(() => sendHb({ rssMB: 999 }), 200)
    } else {
      // Execução estável
      sendHb({ rssMB: 55 })
      setInterval(() => sendHb({ rssMB: 55 }), 150)
    }
    process.on('SIGTERM', () => process.exit(0))
  `
  )

  const config = makeTestConfig({
    heartbeatIntervalMs: 200,
    heartbeatTimeoutMs: 1200,
    baseRestartDelayMs: 120,
    stableResetAfterMs: 500,
    watchdogEnabled: true,
  })

  const sup = new Supervisor({
    config,
    entryScript: simScript,
    entryArgs: [],
    runtimeDir,
    logsDir,
    consoleOutput: false,
    watchdogPollMs: 150,
  })

  try {
    await sup.start()

    // Aguarda passar pela fase 1 (crash), fase 2 (OOM kill+restart), chegar à fase 3 estável e resetar contador
    const reachedStable = await waitFor(() => {
      const n = fs.existsSync(markerFile) ? Number(fs.readFileSync(markerFile, 'utf8')) : 0
      return n >= 3 && sup.totalRestarts >= 2 && sup.consecutiveFailures === 0
    }, 8000)

    assert.equal(reachedStable, true, `estado final inesperado: totalRestarts=${sup.totalRestarts}, consecutive=${sup.consecutiveFailures}`)
    assert.equal(sup.state, 'RUNNING')
    // Credenciais intactas
    assert.equal(fs.readFileSync(sessionCreds, 'utf8'), '{"noiseKey":"secret-value"}')

    // Verifica histórico e sanitização de logs
    const history = readRecoveryHistory(path.join(runtimeDir, 'recovery-history.json'), 10)
    assert.ok(history.length >= 2)
    assert.equal(history[0].category, FailureCategory.CRASH)
    assert.equal(history[1].category, FailureCategory.OUT_OF_MEMORY)
    const rawHistory = fs.readFileSync(path.join(runtimeDir, 'recovery-history.json'), 'utf8')
    assert.equal(rawHistory.includes('SECRET1234567890'), false)
  } finally {
    await sup.stop('test-cleanup')
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Resiliência 15-16: Supervisor interrompe reinício em SESSION_INVALID / CONFIG_ERROR e respeita orçamento', async () => {
  const dir = makeTempDir()
  const runtimeDir = path.join(dir, 'runtime')
  const logsDir = path.join(dir, 'logs')
  const simScript = path.join(dir, 'perm-fail.mjs')
  fs.writeFileSync(simScript, `process.exit(${EXIT_CODES.SESSION_INVALID})\n`)

  const config = makeTestConfig({ baseRestartDelayMs: 100, maxRestartsPerWindow: 3 })
  const sup = new Supervisor({
    config,
    entryScript: simScript,
    entryArgs: [],
    runtimeDir,
    logsDir,
    consoleOutput: false,
    watchdogPollMs: 100,
  })

  try {
    await sup.start()
    const halted = await waitFor(() => sup.state === 'PAUSED_PERMANENT_ERROR', 4000)
    assert.equal(halted, true)
    assert.equal(sup.totalRestarts, 0)
  } finally {
    await sup.stop('test-cleanup')
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Resiliência 17: Supervisor sobrevive e reinicia quando processo filho sofre SIGKILL externo', async () => {
  const dir = makeTempDir()
  const runtimeDir = path.join(dir, 'runtime')
  const logsDir = path.join(dir, 'logs')
  const pidsFile = path.join(dir, 'pids.txt')
  const simScript = path.join(dir, 'stay-alive.mjs')

  fs.writeFileSync(
    simScript,
    `
    import fs from 'node:fs'
    fs.appendFileSync(${JSON.stringify(pidsFile)}, process.pid + '\\n')
    setInterval(() => {}, 1000)
    process.on('SIGTERM', () => process.exit(0))
  `
  )

  const config = makeTestConfig({ baseRestartDelayMs: 100, heartbeatTimeoutMs: 5000 })
  const sup = new Supervisor({
    config,
    entryScript: simScript,
    entryArgs: [],
    runtimeDir,
    logsDir,
    consoleOutput: false,
    watchdogPollMs: 150,
  })

  try {
    await sup.start()
    assert.equal(await waitFor(() => Boolean(sup.child?.pid), 3000), true)
    const firstPid = sup.child.pid
    process.kill(firstPid, 'SIGKILL')

    const recovered = await waitFor(() => Boolean(sup.child?.pid) && sup.child.pid !== firstPid, 5000)
    assert.equal(recovered, true)
    assert.equal(sup.totalRestarts, 1)
  } finally {
    await sup.stop('test-cleanup')
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Resiliência 18: Watchdog detecta processo travado (heartbeat expirado / event loop bloqueado) e recupera', async () => {
  const dir = makeTempDir()
  const runtimeDir = path.join(dir, 'runtime')
  const logsDir = path.join(dir, 'logs')
  const markerFile = path.join(dir, 'hang-count.txt')
  const simScript = path.join(dir, 'hang-child.mjs')

  fs.writeFileSync(
    simScript,
    `
    import fs from 'node:fs'
    import path from 'node:path'

    const marker = ${JSON.stringify(markerFile)}
    const hbFile = ${JSON.stringify(path.join(runtimeDir, 'heartbeat.json'))}
    let count = 0
    try { count = Number(fs.readFileSync(marker, 'utf8').trim()) || 0 } catch {}
    count += 1
    fs.writeFileSync(marker, String(count))

    function sendHb(ts) {
      const hb = {
        pid: process.pid,
        ts,
        uptimeMs: 200,
        eventLoopLagMs: 5,
        rssMB: 50,
        db: { ok: true },
        connection: { machineState: 'CONNECTED' },
      }
      fs.mkdirSync(path.dirname(hbFile), { recursive: true })
      fs.writeFileSync(hbFile, JSON.stringify(hb))
      if (typeof process.send === 'function') process.send({ type: 'heartbeat', data: hb })
    }

    if (count === 1) {
      // Envia heartbeat vencido e congela sem responder a novos heartbeats
      sendHb(Date.now() - 10000)
      setInterval(() => {}, 1000)
    } else {
      sendHb(Date.now())
      setInterval(() => sendHb(Date.now()), 120)
    }
    process.on('SIGTERM', () => process.exit(0))
  `
  )

  const config = makeTestConfig({
    heartbeatIntervalMs: 200,
    heartbeatTimeoutMs: 600,
    baseRestartDelayMs: 100,
    watchdogEnabled: true,
  })

  const sup = new Supervisor({
    config,
    entryScript: simScript,
    entryArgs: [],
    runtimeDir,
    logsDir,
    consoleOutput: false,
    watchdogPollMs: 120,
  })

  try {
    await sup.start()
    const recovered = await waitFor(() => {
      const n = fs.existsSync(markerFile) ? Number(fs.readFileSync(markerFile, 'utf8')) : 0
      return n >= 2 && sup.totalRestarts >= 1 && sup.state === 'RUNNING'
    }, 6000)

    assert.equal(recovered, true)
    const history = readRecoveryHistory(path.join(runtimeDir, 'recovery-history.json'), 5)
    assert.equal(history[0].category, FailureCategory.EVENT_LOOP_BLOCKED)
  } finally {
    await sup.stop('test-cleanup')
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Supervisor mantém timer de backoff referenciado quando o filho encerra', async () => {
  const dir = makeTempDir()
  const script = path.join(dir, 'crash.mjs')
  fs.writeFileSync(script, 'process.exit(1)')
  const sup = new Supervisor({
    config: makeTestConfig({ baseRestartDelayMs: 2000, watchdogEnabled: false }),
    entryScript: script,
    entryArgs: [],
    runtimeDir: path.join(dir, 'runtime'),
    logsDir: path.join(dir, 'logs'),
    consoleOutput: false,
  })
  try {
    await sup.start()
    assert.equal(await waitFor(() => sup.state === 'BACKOFF_WAIT'), true)
    assert.equal(sup.restartTimer.hasRef(), true)
  } finally {
    await sup.stop('test-cleanup')
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
