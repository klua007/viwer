import test from 'node:test'
import assert from 'node:assert/strict'
import { getReleaseChannel, resolveRelease } from '../src/updater/release.js'
import { verifyOriginIntegrity } from '../src/updater/UpdateService.js'

test('main sem pacote recua para branch Arena; main publicada tem prioridade', () => {
  const channel = getReleaseChannel('stable')
  for (const published of [false, true]) {
    const git = (args) => {
      if (args[0] === 'ls-tree') return args[2].endsWith('/main') && !published ? 'README.md' : 'package.json'
      if (args[0] === 'show') return '{"version":"2.0.0"}'
      return ''
    }
    assert.equal(resolveRelease(channel, git).branch, published ? 'main' : channel.fallbackBranch)
  }
})
test('canal não publicado, desconhecido e falha de autenticação não recuam', () => {
  assert.throws(() => getReleaseChannel('beta'), /não publicado/)
  assert.throws(() => getReleaseChannel('toString'), /desconhecido/)
  const denied = new Error('permission denied')
  assert.throws(() => resolveRelease(getReleaseChannel(), () => { throw denied }), (error) => error === denied)
})
test('origem exige host e slug exatos e não revela token', () => {
  const verify = (url) => verifyOriginIntegrity(url, 'klua007', 'viwer')
  assert.equal(verify('git@github.com:klua007/viwer.git').ok, true)
  assert.equal(verify('https://github.com/klua007/viwer.git').ok, true)
  assert.equal(verify('https://evil.example/klua007/viwer').ok, false)
  assert.equal(verify('https://github.com/klua007/viwer-malicioso').ok, false)
  assert.equal(verify('https://secret@evil.example/klua007/viwer').reason.includes('secret'), false)
})
