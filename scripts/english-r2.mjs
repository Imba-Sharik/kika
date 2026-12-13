import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import sharp from 'sharp'

const ENGLISH = fileURLToPath(new URL('../apps/frontend/public/english/', import.meta.url))
const USAGE = [
  'node scripts/english-r2.mjs [--upload] [--limit 1] [--prefix english/] [--concurrency 5]',
  'По умолчанию проверяет локальные WebP из manifest.json без подключения к R2.',
  '--upload требует CF_ACCOUNT_ID, CF_ACCESS_KEY_ID, CF_SECRET_ACCESS_KEY и CF_BUCKET.',
  'CF_PUBLIC_URL задаёт необязательный публичный адрес бакета. Префикс заменяет english/.',
  'Для пробы одного файла добавьте --upload --limit 1. Существующие объекты не перезаписываются.',
].join('\n')

// Не выводим сообщения SDK, заголовки, абсолютные пути и непроверенные аргументы.
class CliError extends Error {}
const digest = (type, bytes) => createHash(type).update(bytes).digest('hex')
const isRecord = value => value && typeof value === 'object' && !Array.isArray(value)

function options(args) {
  let values
  try {
    values = parseArgs({ args, options: {
      upload: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
      limit: { type: 'string' }, prefix: { type: 'string', default: 'english/' },
      concurrency: { type: 'string', default: '5' },
    } }).values
  } catch {
    throw new CliError(USAGE)
  }
  const { limit, concurrency, prefix } = values
  if (limit !== undefined && (!/^[1-9]\d*$/.test(limit) || !Number.isSafeInteger(+limit)))
    throw new CliError('--limit должен быть положительным целым числом')
  if (!/^(?:[1-9]|1[0-2])$/.test(concurrency)) throw new CliError('--concurrency от 1 до 12')
  if (prefix.length > 256 || !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\/?$/.test(prefix))
    throw new CliError('Неверный --prefix')
  return { ...values, limit: limit ? +limit : undefined, concurrency: +concurrency, prefix: prefix.replace(/\/?$/, '/') }
}

function config(env) {
  const { CF_ACCOUNT_ID: account, CF_ACCESS_KEY_ID: accessKeyId, CF_SECRET_ACCESS_KEY: secretAccessKey,
    CF_BUCKET: bucket, CF_PUBLIC_URL: base } = env
  if (!/^[a-f0-9]{32}$/i.test(account ?? '')) throw new CliError('Проверьте CF_ACCOUNT_ID')
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket ?? '')) throw new CliError('Проверьте CF_BUCKET')
  if (![accessKeyId, secretAccessKey].every(v => typeof v === 'string' && /^\S+$/.test(v)))
    throw new CliError('Проверьте CF_ACCESS_KEY_ID и CF_SECRET_ACCESS_KEY')
  if (base) {
    const url = URL.parse(base)
    if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      throw new CliError('Проверьте CF_PUBLIC_URL')
  }
  return {
    bucket, base: base?.replace(/\/+$/, ''),
    clientOptions: {
      region: 'auto', endpoint: 'https://' + account + '.r2.cloudflarestorage.com',
      credentials: { accessKeyId, secretAccessKey }, forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
      maxAttempts: 3, requestHandler: { connectionTimeout: 10000, requestTimeout: 30000, throwOnRequestTimeout: true },
    },
  }
}

// При первой ошибке останавливаем выдачу заданий и ждём уже запущенные.
async function pool(items, concurrency, task) {
  let index = 0
  let error
  async function worker() {
    while (!error && index < items.length) {
      try { await task(items[index++]) } catch (e) { error ??= e }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
  if (error) throw error
}

async function plan(dir, { prefix, limit, concurrency }) {
  let manifest
  try {
    const file = join(dir, 'manifest.json')
    if (!(await lstat(dir)).isDirectory() || !(await lstat(file)).isFile()) throw Error()
    manifest = JSON.parse(await readFile(file, 'utf8'))
  } catch { throw new CliError('Не удалось прочитать manifest.json') }
  if (manifest?.version !== 1 || !isRecord(manifest.words)) throw new CliError('Неверный manifest.json')
  const entries = []
  for (const [word, row] of Object.entries(manifest.words)) {
    if (!/^[a-z]+$/.test(word) || !isRecord(row) || !Object.keys(row).length)
      throw new CliError('Неверная запись в manifest.json')
    for (const [stage, path] of Object.entries(row)) {
      const match = typeof path === 'string' && /^\/english\/([a-z]+)\/(direct|context)(?:-([a-f0-9]{16}))?\.webp$/.exec(path)
      if (!match || match[1] !== word || match[2] !== stage) throw new CliError('Неверный путь WebP в manifest.json')
      const relative = path.slice('/english/'.length)
      entries.push({ key: prefix + relative, file: join(dir, relative), word, hash: match[3] })
    }
  }
  if (!entries.length) throw new CliError('Пустой manifest.json')
  const selected = entries.slice(0, limit)
  await pool(selected, concurrency, async item => {
    try {
      if (!(await lstat(join(dir, item.word))).isDirectory() || !(await lstat(item.file)).isFile()) throw Error()
      const bytes = await readFile(item.file)
      item.sha256 = digest('sha256', bytes)
      if (item.hash && !item.sha256.startsWith(item.hash)) throw Error()
      const input = sharp(bytes, { failOn: 'warning', limitInputPixels: 25_000_000 })
      const meta = await input.metadata()
      if (meta.format !== 'webp' || meta.width !== meta.height || meta.width < 512 || (meta.pages ?? 1) !== 1)
        throw Error()
      await input.raw().toBuffer()
      item.etag = digest('md5', bytes)
      item.size = bytes.length
    } catch { throw new CliError('Ошибка проверки локального WebP ' + item.key) }
  })
  return { selected, total: entries.length }
}

function remoteError(method, item, status) {
  const code = Number.isInteger(status) ? ' (HTTP ' + status + ')' : ''
  return new CliError('Ошибка R2 ' + method + ' ' + item.key + code)
}

async function matches(client, bucket, item) {
  let head
  try {
    head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: item.key }))
  } catch (error) {
    const status = error?.$metadata?.httpStatusCode
    if (status === 404 && ['NotFound', 'NoSuchKey'].includes(error.name)) return false
    throw remoteError('HEAD', item, status)
  }
  const etag = head.ETag?.replace(/^"([a-f0-9]{32})"$/i, '$1').toLowerCase()
  if (etag !== item.etag || (head.ContentLength !== undefined && head.ContentLength !== item.size))
    throw new CliError('Содержимое R2 отличается от локального файла ' + item.key)
  return true
}

async function put(client, bucket, item) {
  const bytes = await readFile(item.file)
  if (digest('sha256', bytes) !== item.sha256) throw new CliError('Файл изменился после проверки ' + item.key)
  let created = true
  try {
    await client.send(new PutObjectCommand({
      Bucket: bucket, Key: item.key, Body: bytes, IfNoneMatch: '*',
      ContentType: 'image/webp',
      CacheControl: item.hash ? 'public, max-age=31536000, immutable' : 'public, max-age=3600, must-revalidate',
    }))
  } catch (error) {
    const status = error?.$metadata?.httpStatusCode
    if (status !== 412 && status !== 409) throw remoteError('PUT', item, status)
    created = false // Другой процесс мог записать тот же объект между HEAD и PUT.
  }
  if (!await matches(client, bucket, item)) throw new CliError('Не найден после загрузки ' + item.key)
  return created
}

export async function run(args, { dir = ENGLISH, env = process.env, makeClient = cfg => new S3Client(cfg) } = {}) {
  const opts = options(args)
  if (opts.help) return USAGE
  const target = opts.upload ? config(env) : undefined
  const { selected, total } = await plan(dir, opts)
  const size = selected.reduce((n, item) => n + item.size, 0)
  const summary = 'Проверено локально ' + selected.length + ' из ' + total + ' WebP (' + size + ' байт)'
  if (!target) return summary + '. Загрузка отключена.'

  const { clientOptions, bucket, base } = target
  const client = makeClient(clientOptions)
  let uploaded = 0
  try {
    // Сначала исключаем конфликты во всём выбранном наборе, затем пишем только отсутствующие.
    await pool(selected, opts.concurrency, async item => { item.exists = await matches(client, bucket, item) })
    await pool(selected.filter(item => !item.exists), opts.concurrency, async item => {
      if (await put(client, bucket, item)) uploaded++
    })
  } finally {
    client.destroy()
  }
  const result = summary + '. Проверено в R2 ' + selected.length + ', загружено ' + uploaded +
    ', уже совпадало ' + (selected.length - uploaded) + '.'
  return base ? result + '\nПример URL ' + base + '/' + selected[0].key : result
}

if (import.meta.main) {
  try { console.log(await run(process.argv.slice(2))) }
  catch (error) {
    console.error(error instanceof CliError ? error.message : 'Не удалось завершить проверку или загрузку WebP')
    process.exitCode = 1
  }
}
