import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { run } from './english-images.mjs'

const dictionary = [
  { word: 'ice cream', sense: 'frozen dessert', visual: 'object' },
  { word: 'sleep', sense: 'be asleep', visual: 'scene' },
  { word: 'however', sense: 'contrast', visual: 'text' },
]

const png = await sharp({
  create: { width: 1024, height: 1024, channels: 3, background: '#eeb861' },
}).png().toBuffer()

function fixture(t, entries = dictionary) {
  const dir = mkdtempSync(join(tmpdir(), 'yukai-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const input = join(dir, 'words.json')
  const output = join(dir, 'cards')
  const work = join(dir, 'run')
  const manifest = join(output, 'manifest.json')
  writeFileSync(input, JSON.stringify(entries))
  const logs = []
  const calls = []
  const send = async (url, opts) => {
    calls.push({ url, ...opts })
    return Response.json({ data: [{ b64_json: png.toString('base64') }] })
  }
  const cli = (args, options = {}) => run([...args, '--input', input],
    { output, work, apiKey: 'test-key', send, log: line => logs.push(line), ...options })
  return { cli, logs, calls, output, dir, manifest, words: () => JSON.parse(readFileSync(manifest)).words }
}

test('План на 3000 слов не требует ключа, не меняет файлы и учитывает лимит', async t => {
  const rows = Array.from({ length: 3000 }, (_, i) => ({
    ...dictionary[0], id: 'word_' + i, sense: 'sense ' + i,
  }))
  const { cli, logs, calls, manifest } = fixture(t, rows)
  await cli(['plan', '--json', '--limit', '3'], { apiKey: '' })
  assert.deepEqual(JSON.parse(logs[0]).map(job => job.id), ['word_0/context', 'word_0/direct', 'word_1/context'])
  await cli(['plan', '--limit', '1'])
  assert.match(logs[1], /0\/6000/)
  assert.equal(calls.length, 0)
  assert.equal(existsSync(manifest), false)
})

test('sync импортирует только подготовленные файлы, возобновляется и не использует API', async t => {
  const { cli, dir, calls, words, logs } = fixture(t)
  for (const key of ['ice_cream', 'sleep']) mkdirSync(join(dir, 'run/queue', key), { recursive: true })
  const first = join(dir, 'run/queue/ice_cream/direct.png')
  const second = join(dir, 'run/queue/sleep/context.png')
  writeFileSync(first, png)
  writeFileSync(second, 'incomplete')
  await assert.rejects(cli(['sync']), /sleep\/context/)
  const url = words()['ice cream'].direct
  assert.ok(url)
  writeFileSync(first, 'do not read this again')
  writeFileSync(second, png)
  await cli(['sync'])
  assert.equal(words()['ice cream'].direct, url)
  assert.ok(words().sleep.context)
  await cli(['sync'])
  assert.equal(logs.at(-1), 'Импортировано 0')
  assert.equal(calls.length, 0)
})

test('Платные запросы требуют ключ и явный лимит, обновление требует точный id', async t => {
  const { cli, calls } = fixture(t)
  await assert.rejects(cli(['generate']), /--limit/)
  await assert.rejects(cli(['generate', '--limit', '1'], { apiKey: '' }), /OPENAI_API_KEY/)
  await assert.rejects(cli(['generate', '--limit', '1', '--refresh']), /--id/)
  await assert.rejects(cli(['generate', '--limit', '1', '--jobs', '6']), /--jobs/)
  await assert.rejects(cli(['generate', '--limit', '1', '--id', '../camera']), /Нет такого/)
  assert.equal(calls.length, 0)
})

test('Параллельные задания не теряют результаты, референсы идут в указанном порядке', async t => {
  const { cli, calls, output, words } = fixture(t)
  await cli(['generate', '--jobs', '2', '--limit', '2'])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, 'https://api.openai.com/v1/images/edits')
  assert.equal(calls[0].headers.Authorization, 'Bearer test-key')
  assert.deepEqual(calls[0].body.getAll('image[]').map(f => f.name), ['context.png', 'neutral.png'])
  assert.deepEqual(calls[1].body.getAll('image[]').map(f => f.name), ['direct.png'])
  const urls = words()['ice cream']
  for (const stage of ['context', 'direct']) {
    assert.ok(urls[stage].startsWith('/english/ice_cream/' + stage + '-'))
    const meta = await sharp(readFileSync(join(output, urls[stage].slice('/english/'.length)))).metadata()
    assert.deepEqual([meta.width, meta.height, meta.format], [768, 768, 'webp'])
  }
  await assert.rejects(cli(['check']), /sleep\/context/)
  await cli(['generate', '--limit', '50'])
  assert.equal(calls.length, 3)
  await cli(['generate', '--limit', '50'], { apiKey: '' })
  await cli(['check'])
  assert.equal(calls.length, 3)
  assert.ok(!words().however)
})

test('После ошибки не повторяем оплаченные кадры, параллельный запуск заблокирован', async t => {
  const { cli, words, calls } = fixture(t)
  let count = 0
  await assert.rejects(cli(['generate', '--limit', '3'], {
    send: async () => {
      if (count++ === 0) {
        await assert.rejects(cli(['generate', '--limit', '3']), /занята/)
        return Response.json({ data: [{ b64_json: png.toString('base64') }] })
      }
      return new Response('quota', { status: 429 })
    },
  }), /ice_cream\/direct.*429/)
  assert.equal(count, 2)
  assert.ok(words()['ice cream'].context)
  await cli(['generate', '--limit', '3'])
  assert.equal(calls.length, 2)
  await cli(['check'])
})

test('Импорт проигнорирует дубликат, отклонит неквадратный файл и сохранит прежнюю версию', async t => {
  const { cli, dir, calls, words, output } = fixture(t)
  const file = join(dir, 'candidate.png')
  const args = ['import', '--id', 'sleep/context', '--file', file]
  writeFileSync(file, png)
  await cli(args)
  const before = words().sleep.context
  writeFileSync(file, await sharp(png).resize(900, 768).toBuffer())
  await cli(args)
  await assert.rejects(cli([...args, '--refresh']), /квадратный/)
  assert.equal(words().sleep.context, before)
  writeFileSync(file, await sharp(png).negate().toBuffer())
  await cli([...args, '--refresh'])
  assert.notEqual(words().sleep.context, before)
  assert.ok(existsSync(join(output, before.slice('/english/'.length))))
  assert.equal(calls.length, 0)
})
