import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync, verify } from 'node:crypto'
import {
  copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { packageRelease } from './package.mjs'

const names = ['yukai_pi.py', 'fish_voice.py', 'requirements-voice.txt']
const testKeys = () => generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const { privateKey, publicKey } = testKeys()

function fixture(t) {
  const root = realpathSync(tmpdir())
  const tmp = mkdtempSync(join(root, 'yukai-pi-package-'))
  t.after(() => {
    assert.equal(realpathSync(tmp), tmp)
    assert.equal(dirname(tmp), root)
    rmSync(tmp, { recursive: true, maxRetries: 3 })
  })
  const dir = join(tmp, 'dist')
  mkdirSync(dir)
  for (const name of names) writeFileSync(join(dir, name), '# Тест ' + name + '\n')
  return dir
}

test('Подпись покрывает версию и содержимое только трёх файлов клиента', t => {
  const dir = fixture(t)
  for (const extra of ['.env', 'soloist.env', 'yukai.service', 'stable.json', 'signing.pem', 'pi_music.py', 'music-worker.cjs']) {
    writeFileSync(join(dir, extra), 'private')
  }
  const envelope = JSON.parse(packageRelease(dir, '1.2.3', privateKey))
  assert.deepEqual(Object.keys(envelope).sort(), ['payload', 'signature'])
  const bytes = Buffer.from(envelope.payload, 'base64')
  const signature = Buffer.from(envelope.signature, 'base64')
  assert.ok(verify(null, bytes, publicKey, signature))
  const { schema, version, files } = JSON.parse(bytes)
  assert.equal(schema, 1)
  assert.equal(version, '1.2.3')
  assert.deepEqual(Object.keys(files).sort(), [...names].sort())
  for (const name of names) {
    assert.deepEqual(Buffer.from(files[name], 'base64'), readFileSync(join(dir, name)))
  }
  assert.ok(!verify(null, Buffer.from(bytes.toString().replace('1.2.3', '4.5.6')), publicKey, signature))
})

test('Принимаем только стабильные числовые версии и ключ устройства', t => {
  const dir = fixture(t)
  for (const v of [null, undefined, 1, '', 'v1.2.3', '0.0.0', '1.0', '1.2.3-beta', '01.2.3',
    '0.00.2', '1.2.03', '1.2.-3', '1.2.1000000', '1.2.3\n']) {
    assert.throws(() => packageRelease(dir, v, privateKey), /версия/)
  }
  assert.ok(packageRelease(dir, '999999.999999.999999', privateKey))
  assert.throws(() => packageRelease(dir, '0.0.1'), /YUKAI_PI_SIGNING_KEY/)
  const wrong = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  assert.throws(() => packageRelease(dir, '0.0.1',
    wrong.privateKey.export({ type: 'pkcs8', format: 'pem' })), /Ed25519/)
  assert.throws(() => packageRelease(dir, '0.0.1', privateKey,
    { publicKeyPem: testKeys().publicKey }), /signing.pub/)
})

test('Разрешено только повышение версии поверх проверенного релиза', t => {
  const dir = fixture(t)
  const previous = packageRelease(dir, '1.9.10', privateKey)
  for (const v of ['0.99.11', '1.8.11', '1.9.9', '1.9.10']) {
    assert.throws(() => packageRelease(dir, v, privateKey, { previous }), /новее/)
  }
  assert.ok(packageRelease(dir, '1.10.0', privateKey, { previous }))
  assert.throws(() => packageRelease(dir, '2.0.0', testKeys().privateKey, { previous }), /Подпись/)
  const forged = JSON.parse(previous)
  forged.payload = Buffer.from('{"version":"0.0.1"}').toString('base64')
  assert.throws(() => packageRelease(dir, '2.0.0', privateKey, { previous: JSON.stringify(forged) }), /Подпись/)
  assert.throws(() => packageRelease(dir, '2.0.0', privateKey, { previous: '' }))
})

test('Отказ при пропущенном, пустом, подменённом или слишком большом файле', t => {
  const dir = fixture(t)
  const path = join(dir, names[0])
  const sign = () => packageRelease(dir, '0.0.1', privateKey)
  unlinkSync(path)
  assert.throws(sign, /ENOENT/)
  mkdirSync(path)
  assert.throws(sign, /Недопустимый файл/)
  rmdirSync(path)
  try {
    linkSync(join(dir, names[1]), path)
    assert.throws(sign, /Недопустимый файл/)
    unlinkSync(path)
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM' || error.syscall !== 'link') throw error
    t.diagnostic('Windows запретила создание жёсткой ссылки в этой среде')
  }
  if (process.platform !== 'win32') {
    symlinkSync(join(dir, names[1]), path)
    assert.throws(sign, /Недопустимый файл/)
    unlinkSync(path)
  }
  writeFileSync(path, '')
  assert.throws(sign, /Недопустимый файл/)
  writeFileSync(path, Buffer.alloc(512 * 1024 + 1))
  assert.throws(sign, /Недопустимый файл/)
  for (const name of names) writeFileSync(join(dir, name), Buffer.alloc(512 * 1024))
  assert.throws(sign, /2 МиБ/)
})

test('CLI подписывает только с закреплённым публичным ключом и сохраняет файл при ошибке', t => {
  const dir = fixture(t)
  const ota = join(dirname(dir), 'ota')
  mkdirSync(ota)
  const script = join(ota, 'package.mjs')
  copyFileSync(new URL('./package.mjs', import.meta.url), script)
  writeFileSync(join(ota, 'signing.pub'), publicKey)
  const run = (...args) => spawnSync(process.execPath, [script, ...args], {
    env: { SystemRoot: process.env.SystemRoot, YUKAI_PI_SIGNING_KEY: privateKey },
    encoding: 'utf8',
  })
  const first = run('1.2.3')
  assert.equal(first.status, 0, first.stderr)
  const path = join(dir, 'stable.json')
  const previous = readFileSync(path, 'utf8')
  assert.equal(previous, packageRelease(dir, '1.2.3', privateKey))
  assert.notEqual(run('1.0.0', path).status, 0)
  assert.equal(readFileSync(path, 'utf8'), previous)
  writeFileSync(join(ota, 'signing.pub'), testKeys().publicKey)
  const bad = run('1.2.4')
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /signing.pub/)
  assert.equal(readFileSync(path, 'utf8'), previous)
})
