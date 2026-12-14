import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { ordinaryMedia, authorizedOrdinaryMedia, saveOrdinaryMedia } from '../src/viewer/ordinary-media.js'

const jid = '5511999990000@s.whatsapp.net'
const sock = { user: { id: '5511999990000:2@s.whatsapp.net' } }
const message = (content, key = {}) => ({ key: { remoteJid: jid, id: 'm1', fromMe: true, ...key }, message: content })
const image = { imageMessage: { mimetype: 'image/jpeg', fileLength: 3 } }

test('mídia direta autorizada; wrappers e flags protegidos são ignorados', () => {
  assert.equal(authorizedOrdinaryMedia(message(image), sock).mediaType, 'image')
  assert.equal(authorizedOrdinaryMedia(message(image, { fromMe: false }), sock), null)
  assert.equal(authorizedOrdinaryMedia(message(image, { fromMe: false }), sock, [jid]).mediaType, 'image')
  assert.equal(authorizedOrdinaryMedia(message(image, { remoteJid: '123@g.us' }), sock, ['123@g.us']), null)
  for (const key of ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'ephemeralMessage', 'documentWithCaptionMessage']) {
    assert.equal(ordinaryMedia(message({ [key]: { message: image } })), null)
    assert.equal(ordinaryMedia(message({ ...image, [key]: {} })), null)
  }
  assert.equal(ordinaryMedia(message({ imageMessage: { ...image.imageMessage, viewOnce: true } })), null)
  assert.equal(ordinaryMedia(message({ imageMessage: { ...image.imageMessage, contextInfo: { expiration: 60 } } })), null)
})

test('stream comum validado; falhas e mídia protegida não deixam arquivos parciais', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ordinary-media-'))
  const values = {
    'features.ordinaryMedia.enabled': true, 'features.ordinaryMedia.authorizedChats': [],
    'media.saveToDisk': true, 'media.tempDir': 'tmp', 'media.saveDir': 'saved',
    'media.downloadTimeoutMs': 1500, 'media.maxFileSizeMB': 1,
    'media.minFreeSpaceMB': 0, 'media.organizeByType': false,
  }
  const config = { get: key => values[key], resolvePath: key => path.join(dir, key) }
  try {
    const save = (m, download) => saveOrdinaryMedia({ message: m, sock, config, download })
    const success = await save(message(image), async () => Readable.from([Buffer.from('abc')]))
    assert.equal((await readFile(success.filePath)).toString(), 'abc')
    assert.deepEqual(await readdir(path.join(dir, 'tmp')), [])
    await assert.rejects(save(message(image), async () => Readable.from((async function* () {
      yield Buffer.from('a')
      throw new Error('stream interrompido')
    })())))
    assert.deepEqual(await readdir(path.join(dir, 'tmp')), [])
    assert.equal((await readdir(path.join(dir, 'saved'))).length, 1)
    assert.equal(await save(message({ viewOnceMessageV2: { message: image } }), async () => {
      assert.fail('não deve acessar mídia protegida')
    }), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
