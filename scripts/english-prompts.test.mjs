import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildJobs, readCourse } from './english-prompts.mjs'

const script = fileURLToPath(new URL('./english-prompts.mjs', import.meta.url))
const pilot = new URL('../apps/frontend/src/features/english/starter.json', import.meta.url)
const first100 = new URL('first100.json', pilot)
const entry = { word: 'bat', sense: 'flying mammal', avoid: 'sports equipment', context: 'A bat in flight.' }

test('Пилот без дублей и визуальных заданий для союзов', () => {
  const jobs = buildJobs(JSON.parse(readFileSync(pilot, 'utf8')))
  assert.equal(jobs.length, 13)
  assert.equal(new Set(jobs.map(job => job.id)).size, jobs.length)
  assert.equal(jobs.some(job => ['because', 'however'].includes(job.word)), false)
  for (const job of jobs) {
    assert.equal(job.referenced_image_paths[0], 'scripts/english-style/' + job.stage + '.png')
    assert.equal(job.referenced_image_paths.length, job.prompt.includes('Yukai') ? 2 : 1)
  }
  assert.deepEqual(jobs.filter(job => job.word === 'camera').map(job => job.stage), ['context', 'direct'])
  assert.ok(jobs.every(job => job.prompt.includes('written text') && job.prompt.includes(job.sense)))
})

test('Первая сотня отсортирована по частотности, у каждого слова одна картинка и вопрос с пропуском', () => {
  const ranks = readCourse(new URL('./english-frequency/ranks.json', import.meta.url))
  assert.equal(ranks.length, 3000)
  assert.equal(new Set(ranks).size, 3000)
  const cards = readCourse(first100)
  assert.equal(cards.length, 100)
  assert.equal(new Set([...cards, ...readCourse(pilot)].map(c => c.word)).size, 112)
  assert.deepEqual(buildJobs(cards).map(job => job.word), cards.map(c => c.word))
  for (const [index, card] of cards.entries()) {
    assert.equal(ranks[card.rank - 1], card.word)
    assert.ok(!index || card.rank > cards[index - 1].rank)
    assert.ok(card.translation.trim())
    assert.equal(card.question.split('___').length, 2)
    assert.doesNotMatch(card.question, new RegExp('\\b' + card.word + '\\b', 'i'))
  }
})

test('Курс покрывает все ранги ровно один раз и содержит три дополнительных слова пилота', () => {
  const words = readCourse(new URL('./english-frequency/ranks.json', import.meta.url))
  const course = readCourse()
  const ranked = course.filter(c => c.rank).sort((a, b) => a.rank - b.rank)
  assert.deepEqual(ranked.map(c => c.word), words)
  assert.deepEqual(course.filter(c => !c.rank).map(c => c.word), ['camera', 'apple', 'umbrella'])
  assert.equal(new Set(course.map(c => c.word)).size, course.length)
  for (const [i, c] of ranked.entries()) {
    assert.equal(i + 1, c.rank)
    assert.match(c.translation, /[а-яё]/i)
    assert.equal(c.question.split('___').length, 2, c.word)
    assert.doesNotMatch(c.question, new RegExp('\\b' + c.word + '\\b', 'i'), c.word)
    if (c.kind) assert.equal(buildJobs([c]).length, c.kind === 'text' ? 0 : 1, c.word)
  }
})

test('Юкай помогает показать жесты, предметы и пейзажи обходятся без портрета', () => {
  const jobs = buildJobs(readCourse())
  for (const word of ['forest', 'wood', 'on', 'in']) {
    const job = jobs.find(j => j.word === word)
    assert.equal(job.referenced_image_paths.length, 1, word)
    assert.ok(!job.prompt.includes('Yukai'), word)
  }
  assert.equal(jobs.find(j => j.word === 'with').referenced_image_paths.length, 2)
  assert.ok(!jobs.some(j => j.word === 'the'))
})

test('JSONL из CLI строит полный курс по умолчанию и отдельный словарь по запросу', () => {
  for (const args of [[], [fileURLToPath(pilot)]]) {
    const expected = buildJobs(args.length ? readCourse(pilot) : readCourse())
    const lines = execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', maxBuffer: 12 * 1024 * 1024 }).trim().split('\n')
    assert.deepEqual(lines.map(line => JSON.parse(line)), expected)
  }
})

test('Разные смыслы одного слова получают отдельные папки и точные промпты', () => {
  const jobs = buildJobs([
    { ...entry, id: 'bat-animal' },
    { word: 'bat', sense: 'baseball bat', id: 'bat_sport', avoid: 'animals', direct: 'Wooden bat.' },
    { ...entry, word: 'flying fox', context: 'Yukai sees a flying fox.' },
  ])
  assert.deepEqual(jobs.map(job => job.id), ['bat-animal/context', 'bat_sport/direct', 'flying_fox/context'])
  for (const job of jobs) {
    assert.ok(job.prompt.includes(job.word) && job.prompt.includes(job.sense))
    assert.ok(job.id.endsWith('/' + job.stage))
  }
  assert.deepEqual(jobs[2].referenced_image_paths, [
    'scripts/english-style/context.png', 'apps/frontend/public/yukai/emotions/neutral.png',
  ])
})

test('Ошибки словаря отклоняются до генерации, тексты обходятся без изображений', () => {
  const text = { word: 'but', sense: 'contrast', text: 'Small ___ strong.' }
  assert.deepEqual(buildJobs([text]), [])
  assert.throws(() => buildJobs([entry, { ...text, context: 'Something' }]), /2 .*текстовая/)
  for (const invalid of [null, [], {}, { ...entry, word: 123 }, { ...entry, sense: {} },
    { ...entry, avoid: '' }, { ...entry, context: true }, { ...entry, direct: ' ' }, { ...text, text: null }]) {
    assert.throws(() => buildJobs([invalid]), /Запись 1/)
  }
  assert.throws(() => buildJobs({}), /массив/)
})

test('Пути, служебные имена и дубли блокируются даже при разных стадиях', () => {
  for (const id of ['..', '../bad', 'a/b', 'a\\b', 'C:bad', 'nul', 'com1', 'lpt3', 'bad.', '', 'bad ', 'a'.repeat(101), null, 5]) {
    assert.throws(() => buildJobs([{ ...entry, id }]), /id/)
  }
  assert.throws(() => buildJobs([{ ...entry, word: 'ice cream' }, { ...entry, id: 'ice_cream' }]), /id/)
  assert.throws(() => buildJobs([entry, { ...entry, id: 'other', sense: ' Flying  MAMMAL ' }]), /значение/)
})

test('Краткий словарь формирует нужные стадии и референсы без ручных описаний', () => {
  const entries = [
    { word: 'camera', sense: 'device for taking photographs', visual: 'object', translation: 'фотоаппарат' },
    { word: 'run', sense: 'move quickly on foot', visual: 'scene' },
    { word: 'however', sense: 'contrast', visual: 'text' },
  ]
  const jobs = buildJobs(entries)
  assert.deepEqual(jobs.map(job => job.id), ['camera/context', 'camera/direct', 'run/context'])
  assert.deepEqual(jobs.map(job => job.referenced_image_paths.length), [2, 1, 2])
  for (const job of jobs) {
    assert.ok(job.prompt.includes(job.word) && job.prompt.includes(job.sense))
    assert.equal(job.prompt.includes('Yukai'), job.stage === 'context')
    assert.ok(!job.prompt.includes('undefined'))
  }
  const replacement = 'Yukai photographs a sparrow.'
  const [first] = buildJobs([{ ...entries[0], context: replacement, avoid: 'phones' }])
  assert.ok(first.prompt.includes(replacement) && first.prompt.includes('phones'))
  for (const extra of [{ visual: 'invalid' }, { visual: 'scene', direct: 'A key' }, { visual: 'object', text: 'hello' }]) {
    assert.throws(() => buildJobs([{ ...entries[0], ...extra }]), /Запись 1/)
  }
})
