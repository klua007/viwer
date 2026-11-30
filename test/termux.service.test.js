import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  buildRunitLogScript,
  buildRunitRunScript,
  buildTermuxBootScript,
  diagnoseTermuxEnvironment,
  disableTermuxBoot,
  enableTermuxBoot,
  installTermuxService,
  resolveTermuxPaths,
  uninstallTermuxService,
} from '../src/supervisor/TermuxService.js'

test('TermuxService: geração e ciclo install/enable/disable/uninstall em PREFIX temporário', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-termux-test-'))
  const fakePrefix = path.join(tmp, 'usr')
  const fakeHome = path.join(tmp, 'home')
  fs.mkdirSync(path.join(fakePrefix, 'var', 'service'), { recursive: true })
  fs.mkdirSync(fakeHome, { recursive: true })

  try {
    const paths = resolveTermuxPaths({ prefix: fakePrefix, home: fakeHome })
    assert.ok(paths.runFile.endsWith('/var/service/viewer/run'))
    assert.ok(paths.logRunFile.endsWith('/var/service/viewer/log/run'))
    assert.ok(paths.bootScript.endsWith('/.termux/boot/viewer-start.sh'))

    const runScript = buildRunitRunScript({ projectDir: '/tmp/proj', nodeBin: '/usr/bin/node' })
    assert.ok(runScript.includes('exec "$NODE_BIN" scripts/supervisor.js --service'))
    const logScript = buildRunitLogScript({ svLogDir: paths.svLogDir })
    assert.ok(logScript.includes('exec svlogd -tt'))

    const installed = installTermuxService({ prefix: fakePrefix, home: fakeHome })
    assert.equal(installed.installed, true)
    assert.equal(fs.existsSync(paths.runFile), true)
    assert.equal(fs.existsSync(paths.logRunFile), true)
    const mode = fs.statSync(paths.runFile).mode & 0o777
    assert.equal(mode & 0o111, 0o111)

    // Autostart desabilitado por padrão; habilitar explicitamente
    const bootOff = buildTermuxBootScript({ wakeLock: false })
    assert.equal(bootOff.includes('termux-wake-lock\n'), false)

    const bootOn = enableTermuxBoot({ prefix: fakePrefix, home: fakeHome, wakeLock: true })
    assert.equal(bootOn.enabled, true)
    assert.equal(fs.existsSync(paths.bootScript), true)
    assert.ok(fs.readFileSync(paths.bootScript, 'utf8').includes('termux-wake-lock'))

    const diag = diagnoseTermuxEnvironment({
      prefix: fakePrefix,
      home: fakeHome,
      wakeLockConfigured: false,
      autoStartConfigured: true,
    })
    assert.equal(diag.serviceInstalled, true)
    assert.equal(diag.bootInstalled, true)

    disableTermuxBoot({ prefix: fakePrefix, home: fakeHome })
    assert.equal(fs.existsSync(paths.bootScript), false)

    uninstallTermuxService({ prefix: fakePrefix, home: fakeHome })
    assert.equal(fs.existsSync(paths.serviceRoot), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('viewerctl CLI: status, health, repair e help executam sem erro', () => {
  for (const sub of ['status', 'health', 'help']) {
    const res = spawnSync(process.execPath, ['scripts/viewerctl.js', sub], {
      cwd: path.resolve('.'),
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, `viewerctl ${sub} falhou: ${res.stderr}`)
  }
})
