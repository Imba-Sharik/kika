// Подписываем только клиент. Ключи, настройки, systemd и модели остаются на Pi.
import { createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const runtime = [
  'yukai_pi.py',
  'fish_voice.py',
  'requirements-voice.txt',
]
const maxFile = 512 * 1024
const maxRelease = 2 * 1024 * 1024

function parseVersion(version) {
  const part = '(?:0|[1-9][0-9]{0,5})'
  const format = new RegExp(`^${part}\\.${part}\\.${part}$`)
  if (typeof version !== 'string' || !format.test(version) || version === '0.0.0') {
    throw new Error('Ожидается версия Pi вида 1.2.3')
  }
  return version.split('.').map(Number)
}

function readRegular(path, limit) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || stat.size > limit) {
    throw new Error(`Недопустимый файл или размер: ${path}`)
  }
  const bytes = readFileSync(path)
  if (bytes.length !== stat.size) throw new Error(`Файл изменился при чтении: ${path}`)
  return bytes
}

function decodeBase64(value) {
  if (typeof value !== 'string' || !value.length) throw new Error('Неверный формат stable.json')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) throw new Error('Некорректная кодировка base64')
  return bytes
}

function checkUpgrade(next, previous, key) {
  const envelope = JSON.parse(previous)
  const bytes = decodeBase64(envelope.payload)
  if (!verify(null, bytes, key, decodeBase64(envelope.signature))) {
    throw new Error('Подпись предыдущего релиза недействительна')
  }
  const payload = JSON.parse(bytes)
  if (payload.schema !== 1) throw new Error('Неизвестная схема предыдущего релиза')
  const current = parseVersion(payload.version)
  const first = next.findIndex((part, i) => part !== current[i])
  if (first < 0 || next[first] < current[first]) {
    throw new Error(`Версия должна быть новее ${payload.version}`)
  }
}

export function packageRelease(dir, version, privateKeyPem, { previous, publicKeyPem } = {}) {
  const next = parseVersion(version)
  if (!privateKeyPem) throw new Error('Не задан YUKAI_PI_SIGNING_KEY')
  const key = createPrivateKey(privateKeyPem)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Для подписи нужен ключ Ed25519')
  const publicKey = createPublicKey(key)
  if (publicKeyPem !== undefined && (!/^-----BEGIN PUBLIC KEY-----/.test(publicKeyPem)
      || !publicKey.equals(createPublicKey(publicKeyPem)))) {
    throw new Error('Ключ подписи не соответствует signing.pub')
  }
  if (previous !== undefined) checkUpgrade(next, previous, publicKey)

  if (!lstatSync(resolve(dir)).isDirectory()) throw new Error('Недопустимая папка сборки Pi')
  const files = {}
  for (const name of runtime) {
    files[name] = readRegular(join(dir, name), maxFile).toString('base64')
  }
  const bytes = Buffer.from(JSON.stringify({ schema: 1, version, files }))
  const result = JSON.stringify({
    payload: bytes.toString('base64'),
    signature: sign(null, bytes, key).toString('base64'),
  })
  if (Buffer.byteLength(result) > maxRelease) throw new Error('Размер stable.json превышает 2 МиБ')
  return result
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = fileURLToPath(new URL('../dist/', import.meta.url))
  const [version, previous] = process.argv.slice(2)
  const result = packageRelease(dir, version, process.env.YUKAI_PI_SIGNING_KEY, {
    publicKeyPem: readRegular(fileURLToPath(new URL('signing.pub', import.meta.url)), 4096),
    previous: previous === undefined ? undefined : readRegular(previous, maxRelease),
  })
  // Полный файл появляется атомарно. Существующую ссылку stable.json не разыменовываем.
  const temp = join(dir, `.stable-${randomUUID()}`)
  writeFileSync(temp, result, { flag: 'wx' })
  try {
    renameSync(temp, join(dir, 'stable.json'))
  } catch (error) {
    unlinkSync(temp)
    throw error
  }
  console.log(`Yukai Pi ${version} · stable.json · ${Buffer.byteLength(result)} байт`)
}
