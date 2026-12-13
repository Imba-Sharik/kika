import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { englishImageProps, resolveImageSource, textClues } from './imageSource.ts'

const camera = { context: '/english/camera/context-0123456789abcdef.webp', direct: '/english/camera/direct.webp' }
const manifest = {
  version: 1,
  words: {
    camera,
    'ice cream': { direct: '/english/ice_cream/direct.webp' },
    bank_river: { context: '/english/bank_river/context.webp' },
    bank_money: { context: '/english/bank_money/context.webp' },
  },
}
const clues = textClues([
  { word: 'because', sense: 'introduce a reason', text: 'I stayed home ___ I was ill.' },
  { word: 'however', sense: 'introduce a contrast', visual: 'text' },
])
const resolve = query => resolveImageSource(query, manifest, clues)

test('Чат предпочитает сюжет, словарь и явная подсказка показывают предмет', () => {
  assert.equal(resolve(' Camera ').url, camera.context)
  assert.equal(resolve('Camera | DIRECT').url, camera.direct)
})

test('CDN сохраняет вложенный путь и вариант картинки для чата и словаря', () => {
  assert.equal(englishImageProps(resolve('camera').url, 'https://cdn.example.com').src,
    'https://cdn.example.com' + camera.context)
  assert.equal(englishImageProps(resolve('camera|direct').url, ' https://cdn.example.com/yukai/// ').src,
    'https://cdn.example.com/yukai' + camera.direct)
})

test('При ошибке CDN локальная картинка загружается только один раз', () => {
  const { src, onError } = englishImageProps(camera.context, 'https://cdn.example.com/yukai')
  const requests = [src]
  const currentTarget = {
    getAttribute: name => name === 'src' ? requests.at(-1) : null,
    setAttribute(name, value) {
      assert.equal(name, 'src')
      requests.push(value)
    },
  }
  onError({ currentTarget })
  onError({ currentTarget })
  assert.deepEqual(requests, ['https://cdn.example.com/yukai' + camera.context, camera.context])
})

test('Пустая или некорректная настройка оставляет локальный адрес без повторных загрузок', () => {
  for (const cdn of ['', '   ', '/relative', 'http://cdn.example.com', 'https://user:pass@cdn.example.com',
    'https://cdn.example.com/?key=foo', 'https://cdn.example.com/#frag']) {
    assert.deepEqual(englishImageProps(camera.direct, cdn), { src: camera.direct })
  }
})

test('Сторонние фото и пути за пределами /english/ загружаются без CDN', () => {
  for (const src of ['https://api.example.com/english/photo.jpg', '/api/img?url=/english/photo', '/english-other/a.webp']) {
    assert.deepEqual(englishImageProps(src, 'https://cdn.example.com'), { src })
  }
})

test('У частично готовой пары запрашивается только существующая картинка', () => {
  assert.equal(resolve('ice  cream').url, '/english/ice_cream/direct.webp')
  assert.equal(resolve('bank_river|direct').url, '/english/bank_river/context.webp')
  assert.equal(resolve('bank_money').url, '/english/bank_money/context.webp')
})

test('Текстовые слова сохраняют задание, остальным доступен поиск без суффикса', () => {
  assert.deepEqual(resolve('Because|direct'), { word: 'because', text: clues.get('because') })
  assert.deepEqual(resolve('however'), { word: 'however', text: 'introduce a contrast' })
  assert.deepEqual(resolve('strange word|direct'), { word: 'strange word' })
  assert.deepEqual(resolve('constructor'), { word: 'constructor' })
})

test('В поставляемом манифесте перечислены готовые WebP', () => {
  const assets = new URL('../../../public/', import.meta.url)
  const shipped = JSON.parse(readFileSync(new URL('english/manifest.json', assets), 'utf8'))
  assert.equal(shipped.version, 1)
  for (const [word, variants] of Object.entries(shipped.words)) {
    for (const stage of ['context', 'direct']) {
      if (!variants[stage]) continue
      const { url } = resolveImageSource(word + '|' + stage, shipped, new Map())
      assert.match(url, /^\/english\/[a-z0-9_-]+\/(?:direct|context)(?:-[a-f0-9]{16})?\.webp$/)
      assert.ok(existsSync(new URL(url.slice(1), assets)), url)
    }
  }
})

test('Для каждого слова первой сотни чат и словарь используют локальную иллюстрацию', () => {
  const read = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))
  const course = read('../english/first100.json')
  const shipped = read('../../../public/english/manifest.json')
  const text = textClues(read('../english/starter.json'))
  const images = new Set()
  for (const card of course) {
    const { word } = card
    const source = resolveImageSource(word, shipped, text)
    const stage = card.context ? 'context' : 'direct'
    assert.ok(source.url?.startsWith('/english/' + word + '/' + stage + '-'), word)
    assert.equal(resolveImageSource(word + '|direct', shipped, text).url, source.url, word)
    images.add(source.url)
  }
  assert.equal(images.size, 100)
})
