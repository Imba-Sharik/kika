import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import sharp from 'sharp'
import { buildJobs, readCourse } from './english-prompts.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const MODEL = 'gpt-image-2.5-sunburst'
const SIZE = 768
const QUALITY = 91

const help = [
  'node scripts/english-images.mjs [plan|check|import|sync|generate] [параметры]',
  '  plan                       очередь без сети, по умолчанию',
  '  check                      проверить готовые WebP и наличие всех карточек',
  '  import --id key/direct --file image.png   подключить готовую иллюстрацию без API',
  '  sync                       импортировать готовые .english-images/queue/слово/стадия.png',
  '  generate --limit 2         платный Images API, требуется OPENAI_API_KEY',
  '  --input words.json         свой словарь вместо встроенного курса',
  '  --id key/context           выбрать один кадр по идентификатору',
  '  --refresh                  новая версия только указанного --id',
  '  --limit N                  максимум изображений за этот запуск',
  '  --jobs N                   параллельные запросы 1–4, по умолчанию 1',
  '  --json                     вывести задания плана в JSON',
].join('\n')

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
}

function positive(value, max, flag) {
  if (!/^[1-9]\d*$/.test(value) || Number(value) > max) throw Error(flag + ' ожидает число от 1 до ' + max)
  return Number(value)
}

function options(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      input: { type: 'string' }, id: { type: 'string' }, file: { type: 'string' },
      jobs: { type: 'string' }, limit: { type: 'string' }, refresh: { type: 'boolean' },
      json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  })
  const command = positionals[0] ?? 'plan'
  if (values.help) return { help: true }
  if (!['plan', 'check', 'generate', 'import', 'sync'].includes(command) || positionals.length > 1) throw Error(help)
  if (values.json && command !== 'plan') throw Error('--json доступен только для plan')
  if (command === 'generate' && !values.limit) throw Error('Укажите явный лимит платных запросов --limit N')
  if (command !== 'generate' && values.jobs) throw Error('--jobs доступен только для generate')
  if (command === 'import' && (!values.id || !values.file)) throw Error('Нужны --id и --file')
  if (command !== 'import' && values.file) throw Error('--file доступен только для import')
  if (values.refresh && (!values.id || command === 'check')) throw Error('--refresh требует --id и не применяется с check')
  if (values.limit && !['plan', 'generate'].includes(command)) throw Error('--limit доступен для plan и generate')
  return { ...values, command, jobs: positive(values.jobs ?? '1', 4, '--jobs'),
    limit: values.limit === undefined ? Infinity : positive(values.limit, 10000, '--limit') }
}

// Сначала пишем новый файл рядом, затем за одну операцию переключаем читателей на него.
function atomicWrite(path, bytes) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, bytes, { flag: 'wx' })
    renameSync(temp, path)
  } finally {
    if (existsSync(temp)) unlinkSync(temp)
  }
}

function lock(dir) {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'generator.lock')
  try {
    writeFileSync(file, String(process.pid), { flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    throw Error('Очередь занята. Если процесс уже завершён, проверьте PID в ' + file + ' и уберите файл блокировки.')
  }
  return () => unlinkSync(file)
}

function prepare(entries, dir) {
  const manifest = join(dir, 'manifest.json')
  const data = existsSync(manifest) ? readJson(manifest) : { version: 1, words: {} }
  if (data.version !== 1 || !data.words || typeof data.words !== 'object' || Array.isArray(data.words))
    throw Error('Некорректный manifest.json')
  const words = new Map(Object.entries(data.words))
  const keys = new Map(entries.map(row => [row.id ?? row.word.replaceAll(' ', '_'), row.id ?? row.word]))
  function asset(job) {
    const slug = job.id.split('/')[0]
    const key = keys.get(slug)
    const url = words.get(key)?.[job.stage]
    if (!url) return
    const prefix = '/english/' + job.id
    if (typeof url !== 'string' || !url.startsWith(prefix) || !/^(?:-[a-f0-9]{16})?\.webp$/.test(url.slice(prefix.length)))
      throw Error('Неверный путь в manifest.json для ' + job.id)
    return join(dir, url.slice('/english/'.length))
  }
  function commit() {
    const next = { version: 1, words: Object.fromEntries(words) }
    atomicWrite(manifest, JSON.stringify(next, null, 2) + '\n')
  }
  async function save(job, bytes, batch = false) {
    const input = sharp(bytes, { limitInputPixels: 25_000_000, failOn: 'warning' })
    const meta = await input.metadata()
    if (!['png', 'jpeg', 'webp'].includes(meta.format) || meta.width !== meta.height ||
        meta.width < SIZE || (meta.pages ?? 1) > 1)
      throw Error('Нужен квадратный PNG, JPEG или WebP размером от 768×768')
    const webp = await input.rotate().resize(SIZE, SIZE).webp({ quality: QUALITY }).toBuffer()
    const hash = createHash('sha256').update(webp).digest('hex').slice(0, 16)
    const relative = job.id + '-' + hash + '.webp'
    const out = join(dir, relative)
    atomicWrite(out, webp)
    const key = keys.get(job.id.split('/')[0])
    words.set(key, { ...words.get(key), [job.stage]: '/english/' + relative })
    // Задания завершаются в разном порядке. Между изменением Map и записью нет await.
    if (!batch) commit()
    return relative
  }
  return { asset, save, commit }
}

// Полное декодирование для check, быстрый контроль наличия для повторного запуска.
async function inspect(file) {
  const data = readFileSync(file)
  const decoder = sharp(data, { failOn: 'warning', limitInputPixels: 25_000_000 })
  const meta = await decoder.metadata()
  if (meta.format !== 'webp' || meta.width !== meta.height || meta.width < 512) throw Error('Неверный WebP ' + file)
  await decoder.raw().toBuffer()
  return { bytes: data.length, legacy: meta.width < SIZE }
}

// Ключ доступен только этому процессу. Не повторяем неоднозначные платные запросы после сбоев сети.
export async function generate(job, refs, apiKey, send = fetch) {
  const body = new FormData()
  body.set('model', MODEL)
  body.set('prompt', job.prompt)
  body.set('size', '1024x1024')
  body.set('quality', 'high')
  body.set('output_format', 'png')
  for (const file of job.referenced_image_paths) body.append('image[]', refs.get(file), basename(file))
  const response = await send('https://api.openai.com/v1/images/edits', {
    method: 'POST', headers: { Authorization: 'Bearer ' + apiKey }, body,
    signal: AbortSignal.timeout(300_000), redirect: 'error',
  })
  if (!response.ok) {
    const wait = response.headers.get('retry-after')
    throw Error('Images API HTTP ' + response.status + (wait ? ' Retry-After ' + wait : ''))
  }
  const result = await response.json()
  const encoded = result.data?.[0]?.b64_json
  if (!encoded) throw Error('В ответе Images API нет изображения')
  return Buffer.from(encoded, 'base64')
}

export async function run(args, {
  output = join(root, 'apps/frontend/public/english'),
  work = join(root, '.english-images'),
  apiKey = process.env.OPENAI_API_KEY, send, log = console.log,
} = {}) {
  const opts = options(args)
  if (opts.help) return log(help)
  const entries = readCourse(opts.input)
  const jobs = buildJobs(entries).filter(job => opts.id === undefined || opts.id === job.id)
  if (opts.id !== undefined && !jobs.length) throw Error('Нет такого изображения в словаре: ' + opts.id)
  const unlock = ['import', 'generate', 'sync'].includes(opts.command) ? lock(work) : null
  try {
    const { asset, save, commit } = prepare(entries, output)
    const pending = []
    let bytes = 0
    let legacy = 0
    for (const job of jobs) {
      const file = asset(job)
      if (opts.refresh || !file || !existsSync(file) || !statSync(file).size) pending.push(job)
      else if (opts.command === 'check') {
        const result = await inspect(file)
        bytes += result.bytes
        if (result.legacy) legacy++
      }
    }
    const queue = pending.slice(0, opts.limit)
    if (opts.json) return log(JSON.stringify(queue))
    log('Готово ' + (jobs.length - pending.length) + '/' + jobs.length + ', в очереди ' + pending.length)
    if (opts.command === 'check') {
      log('Размер ' + bytes + ' Б, старых карточек менее 768 px — ' + legacy)
      if (pending.length) throw Error('Отсутствуют: ' + pending.slice(0, 10).map(job => job.id).join(', '))
      return
    }
    if (opts.command === 'plan') {
      for (const job of queue) log(job.id + ' — ' + job.sense)
      return
    }
    if (!queue.length) return
    if (opts.command === 'import') return log(await save(queue[0], readFileSync(resolve(opts.file))))
    if (opts.command === 'sync') {
      let imported = 0
      const failed = []
      for (const job of queue) {
        const source = join(work, 'queue', job.id + '.png')
        if (!existsSync(source)) continue
        try {
          await save(job, readFileSync(source), true)
          imported++
        } catch (error) {
          failed.push(job.id + ' — ' + error.message)
        }
      }
      // Одна атомарная замена манифеста на пакет. Частые замены в Windows
      // конфликтуют с процессами, читающими JSON при изменении файлов.
      if (imported) commit()
      log('Импортировано ' + imported)
      if (failed.length) throw Error(failed.join('\n'))
      return
    }
    if (!apiKey?.trim()) throw Error('Нужен OPENAI_API_KEY. Для готовых файлов используйте import.')
    const refs = new Map()
    for (const job of queue) for (const name of job.referenced_image_paths) {
      if (!refs.has(name)) refs.set(name, new Blob([readFileSync(join(root, name))], { type: name.endsWith('.webp') ? 'image/webp' : 'image/png' }))
    }
    log('Платная генерация ' + MODEL + ', максимум запросов ' + queue.length)
    let cursor = 0
    let completed = 0
    const errors = []
    async function worker() {
      while (!errors.length && cursor < queue.length) {
        const job = queue[cursor++]
        try {
          const bytes = await generate(job, refs, apiKey, send)
          const path = await save(job, bytes)
          log('[' + (++completed) + '/' + queue.length + '] ' + path)
        } catch (error) {
          errors.push(job.id + ' — ' + error.message)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(opts.jobs, queue.length) }, worker))
    if (errors.length) throw Error(errors.join('\n'))
  } finally {
    unlock?.()
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  run(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
