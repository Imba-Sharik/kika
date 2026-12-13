import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import sharp from 'sharp'
import { run } from './english-r2.mjs'

const env = {
  CF_ACCOUNT_ID: 'a'.repeat(32), CF_ACCESS_KEY_ID: 'fake-key', CF_SECRET_ACCESS_KEY: 'fake-secret',
  CF_BUCKET: 'test-bucket', CF_PUBLIC_URL: 'https://static.example.org/',
}
const body = await sharp({ create: { width: 768, height: 768, channels: 3, background: 'red' } }).webp().toBuffer()
const hash = createHash('sha256').update(body).digest('hex').slice(0, 16)
const etag = createHash('md5').update(body).digest('hex')
const legacy = 'english/apple/direct.webp'
const hashed = 'english/book/context-' + hash + '.webp'
const words = { apple: { direct: '/' + legacy }, book: { context: '/' + hashed } }

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'english-r2-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const manifest = data => writeFile(join(dir, 'manifest.json'), JSON.stringify({ version: 1, words: data }))
  await manifest(words)
  await mkdir(join(dir, 'apple'))
  await mkdir(join(dir, 'book'))
  await writeFile(join(dir, 'apple/direct.webp'), body)
  await writeFile(join(dir, 'book/context-' + hash + '.webp'), body)
  await writeFile(join(dir, 'apple/context.webp'), body) // Сирота, выгружать нельзя.
  return { dir, manifest }
}

const failure = (name, code) => Object.assign(new Error(env.CF_SECRET_ACCESS_KEY), {
  name, $metadata: { httpStatusCode: code },
})

function fakeR2(intercept) {
  const db = new Map()
  const puts = []
  const heads = []
  const state = { db, puts, heads, active: 0, peak: 0, closed: false }
  state.makeClient = options => {
    state.config = options
    return {
      destroy() { state.closed = true },
      async send(command) {
        const { Key, Bucket, Body } = command.input
        assert.equal(Bucket, env.CF_BUCKET)
        assert.ok(command instanceof HeadObjectCommand || command instanceof PutObjectCommand)
        const put = command instanceof PutObjectCommand
        if (put) puts.push(command.input)
        else heads.push(command.input)
        state.active++
        state.peak = Math.max(state.peak, state.active)
        try {
          await sleep(2)
          await intercept?.({ put, db, Key, heads, puts })
          if (put) {
            if (db.has(Key)) throw failure('PreconditionFailed', 412)
            db.set(Key, { ETag: '"' + createHash('md5').update(Body).digest('hex') + '"', ContentLength: Body.length })
            return {}
          }
          if (!db.has(Key)) throw failure('NotFound', 404)
          return db.get(Key)
        } finally { state.active-- }
      },
    }
  }
  return state
}

test('по умолчанию проверяет только опубликованные WebP без чтения ключей и сети', async t => {
  const { dir } = await fixture(t)
  const result = await run([], { dir, env: new Proxy({}, { get: assert.fail }), makeClient: assert.fail })
  assert.match(result, /2 из 2 WebP/)
  assert.match(result, /Загрузка отключена/)
})

test('загрузка соблюдает префикс, политику кеширования и ограничение параллельности, повтор идемпотентен', async t => {
  const { dir } = await fixture(t)
  const storage = fakeR2()
  const cfg = { dir, env, makeClient: storage.makeClient }
  const args = ['--upload', '--concurrency', '1']
  const first = await run(args, cfg)
  assert.equal(storage.config.endpoint, 'https://' + env.CF_ACCOUNT_ID + '.r2.cloudflarestorage.com')
  assert.equal(storage.config.region, 'auto')
  assert.equal(storage.config.forcePathStyle, true)
  assert.equal(storage.peak, 1)
  assert.equal(storage.closed, true)
  assert.deepEqual(storage.puts.map(item => item.Key), [legacy, hashed])
  assert.deepEqual(storage.heads.map(item => item.Key), [legacy, hashed, legacy, hashed])
  for (const item of storage.puts) {
    assert.equal(item.IfNoneMatch, '*')
    assert.equal(item.ContentType, 'image/webp')
    assert.deepEqual(item.Body, body)
  }
  assert.doesNotMatch(storage.puts[0].CacheControl, /immutable/)
  assert.match(storage.puts[1].CacheControl, /max-age=31536000, immutable/)
  assert.ok(first.includes(env.CF_PUBLIC_URL + legacy))
  assert.match(first, /загружено 2/)
  assert.doesNotMatch(first, /fake-key|fake-secret/)
  const second = await run(args, cfg)
  assert.match(second, /загружено 0, уже совпадало 2/)
  assert.equal(storage.puts.length, 2)
})

test('проба одного файла с другим префиксом и без публичного адреса', async t => {
  const { dir } = await fixture(t)
  const storage = fakeR2()
  const result = await run(['--upload', '--limit', '1', '--prefix', 'preview/v2'], {
    dir, env: { ...env, CF_PUBLIC_URL: undefined }, makeClient: storage.makeClient,
  })
  assert.deepEqual([...storage.db.keys()], ['preview/v2/apple/direct.webp'])
  assert.doesNotMatch(result, /https:/)
  assert.match(result, /1 из 2/)
})

test('SDK сериализует условный PUT и распознаёт пустой HEAD 404 без сети', async t => {
  const { dir } = await fixture(t)
  const requests = []
  const requestHandler = {
    async handle({ method, hostname, path, headers }) {
      requests.push({ method, hostname, path, type: headers['content-type'], condition: headers['if-none-match'] })
      const missing = requests.length === 1
      return { response: {
        statusCode: missing ? 404 : 200,
        headers: missing ? {} : { etag: '"' + etag + '"', 'content-length': String(body.length) },
        body: Readable.from([]),
      } }
    },
  }
  await run(['--upload', '--limit', '1'], {
    dir, env, makeClient: options => new S3Client({ ...options, requestHandler, maxAttempts: 1 }),
  })
  assert.deepEqual(requests.map(req => req.method), ['HEAD', 'PUT', 'HEAD'])
  assert.equal(requests[1].hostname, env.CF_ACCOUNT_ID + '.r2.cloudflarestorage.com')
  assert.equal(requests[1].path, '/' + env.CF_BUCKET + '/' + legacy)
  assert.equal(requests[1].type, 'image/webp')
  assert.equal(requests[1].condition, '*')
})

test('чужие пути, хеши и испорченные WebP отклоняются до обращения к R2', async t => {
  const { dir, manifest } = await fixture(t)
  const cfg = { dir, env, makeClient: assert.fail }
  for (const path of ['/english/../direct.webp', '/english/apple/context.webp', '/english/apple/direct.png',
    '/english/other/direct.webp', 'https://example.org/english/apple/direct.webp', '/english/apple/direct.webp?x']) {
    await manifest({ apple: { direct: path } })
    await assert.rejects(run(['--upload'], cfg), /Неверный путь/)
  }
  await manifest(words)
  await writeFile(join(dir, 'book/context-' + hash + '.webp'), Buffer.concat([body, Buffer.from('changed')]))
  await assert.rejects(run(['--upload'], cfg), /локального WebP/)
  await writeFile(join(dir, 'apple/direct.webp'), 'not webp')
  await assert.rejects(run(['--upload', '--limit', '1'], cfg), /локального WebP/)
})

test('неверные параметры и неполная конфигурация не запускают клиент', async () => {
  const cfg = { env, makeClient: assert.fail, dir: 'absent' }
  for (const args of [['--limit', '0'], ['--limit', '1.5'], ['--concurrency', '13'],
    ['--prefix', 'a/../b'], ['--prefix', '/'], ['--prefix', 'a//b'], ['--force']]) {
    await assert.rejects(run(['--upload', ...args], cfg), /--/)
  }
  for (const override of [{ CF_ACCOUNT_ID: 'other.host/' }, { CF_ACCESS_KEY_ID: '' },
    { CF_BUCKET: 'bad/bucket' }, { CF_SECRET_ACCESS_KEY: undefined }, { CF_PUBLIC_URL: 'https://user:pass@example.org' }]) {
    await assert.rejects(run(['--upload'], { ...cfg, env: { ...env, ...override } }), /Проверьте CF_/)
  }
})

test('конфликт ETag или размера останавливает весь набор до первого PUT', async t => {
  const { dir } = await fixture(t)
  for (const head of [{ ETag: 'other' }, { ETag: etag, ContentLength: 1 }, {}]) {
    const storage = fakeR2()
    storage.db.set(hashed, head)
    await assert.rejects(run(['--upload'], { dir, env, makeClient: storage.makeClient }), /отличается/)
    assert.equal(storage.puts.length, 0)
    assert.ok(storage.closed)
  }
})

test('гонка между HEAD и PUT разрешается только при совпадении результата', async t => {
  const { dir } = await fixture(t)
  for (const same of [true, false]) {
    const storage = fakeR2(({ put, db, Key }) => { if (put) db.set(Key, { ETag: same ? etag : 'other' }) })
    const task = run(['--upload', '--limit', '1'], { dir, env, makeClient: storage.makeClient })
    if (same) assert.match(await task, /загружено 0, уже совпадало 1/)
    else await assert.rejects(task, /отличается/)
    assert.equal(storage.heads.length, 2)
    assert.equal(storage.puts.length, 1)
  }
})

test('проверяет итог после успешного PUT и обнаруживает потерянный объект', async t => {
  const { dir } = await fixture(t)
  const storage = fakeR2(({ put, db, Key }) => { if (!put) db.delete(Key) })
  await assert.rejects(run(['--upload', '--limit', '1'], { dir, env, makeClient: storage.makeClient }), /Не найден/)
  assert.equal(storage.puts.length, 1)
  assert.equal(storage.heads.length, 2)
})

test('ошибки доступа и бакета не трактуются как отсутствие объекта, ключи не попадают в сообщение', async t => {
  const { dir } = await fixture(t)
  for (const [name, code] of [['AccessDenied', 403], ['NoSuchBucket', 404], ['Timeout', 504]]) {
    const storage = fakeR2(() => { throw failure(name, code) })
    await assert.rejects(run(['--upload'], { dir, env, makeClient: storage.makeClient }), error => {
      assert.match(error.message, /Ошибка R2 HEAD/)
      assert.ok(error.message.includes(String(code)))
      assert.doesNotMatch(error.message, /fake-secret|fake-key/)
      return true
    })
    assert.equal(storage.active, 0)
    assert.equal(storage.puts.length, 0)
  }
})
