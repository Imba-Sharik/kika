import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { cefrBands, isEstimated, placementWords, spokenOrder, wordCefr, wordLevel } from './course/levels.ts'
import { curriculum, pictures, lessonCard } from './course/catalog.ts'
import { nextTarget } from './vocabularyTurn.ts'
import { cefrLabel } from './adaptive.ts'

const load = path => JSON.parse(readFileSync(new URL(path + '.json', import.meta.url), 'utf8'))
const cards = ['first100', 'starter', 'course/1', 'course/2', 'course/3'].flatMap(file => load('./' + file))
const data = load('../../../public/english/cefr')
const source = readFileSync(new URL('../../../../../scripts/english-frequency/cefr/course.tsv', import.meta.url), 'utf8')
const rows = source.trim().split(/\r?\n/).slice(1).map(line => line.split('\t'))

test('Все словоформы имеют ровно один уровень, старый книжный ранг не используется', () => {
  assert.deepEqual(cefrBands, ['A1','A2','B1','B2','C1','C2'])
  assert.equal(cards.length, 3003)
  assert.equal(new Set(spokenOrder).size, cards.length)
  assert.equal(spokenOrder.length, cards.length)
  assert.deepEqual(curriculum.map(c => c.word), spokenOrder)
  assert.deepEqual(pictures.map(c => c.word), spokenOrder.filter(w => lessonCard(w).picture))
  for (const { word } of cards) {
    const label = wordCefr(word)
    assert.ok(cefrBands.includes(label), word)
    assert.equal(cefrLabel(wordLevel(word)), label)
  }
  assert.equal(wordCefr('unknown-to-course'), undefined)
  assert.equal(wordCefr('DOG'), 'A1')
  assert.equal(wordCefr('apple'), 'A1')
  assert.equal(wordCefr('court'), 'A2') // корт
  assert.equal(wordCefr('book'), 'A1') // книга, не бронирование
  assert.equal(wordCefr('saw'), wordCefr('see'))
  assert.equal(wordCefr('found'), wordCefr('find'))
  assert.equal(wordCefr('standing'), wordCefr('stand'))
  assert.equal(wordCefr('integration'), 'C2')
})

test('У каждого слова есть источник оценки и измеренная частота речи. Порядок воспроизводим', () => {
  assert.equal(rows.length, cards.length)
  assert.deepEqual(rows.map(r => r[0]), Object.values(data.levels).flat())
  const estimates = rows.filter(r => r[3] === 'Yukai').map(r => r[0])
  assert.deepEqual(data.estimated, estimates)
  assert.equal(isEstimated('hath'), true)
  assert.equal(isEstimated('saw'), false)
  let prev = Infinity
  let band
  for (const [word, translation, level, origin, lemma, , oanc, tube, score] of rows) {
    assert.equal(lessonCard(word).translation, translation)
    assert.equal(level, wordCefr(word))
    assert.ok(['CEFR-J', 'Octanove', 'Yukai'].includes(origin))
    assert.equal(!!lemma, origin !== 'Yukai', word)
    assert.equal(isEstimated(word), origin === 'Yukai')
    assert.ok(Number(tube) > 0)
    const priority = oanc ? Number(oanc) * 0.7 + Number(tube) * 0.3 : Number(tube)
    assert.ok(Math.abs(Number(score) - priority) < 0.0001, word)
    if (band === level) assert.ok(Number(score) <= prev, word)
    band = level
    prev = Number(score)
  }
  assert.equal(rows.filter(r => r[6]).length, 2764)
  assert.ok(spokenOrder.indexOf('integration') < spokenOrder.indexOf('thou'))
  assert.ok(spokenOrder.indexOf('time') < spokenOrder.indexOf('apple'))
})

test('Тест использует опорные слова с подтверждённым уровнем, в режиме картинок остаются только иллюстрации', () => {
  const seen = new Set()
  assert.equal(placementWords.length, cefrBands.length)
  for (const [i, words] of placementWords.entries()) {
    assert.ok(words.length >= 8)
    for (const word of words) {
      assert.ok(!seen.has(word), word)
      seen.add(word)
      assert.equal(wordLevel(word), i + 1, word)
      assert.equal(isEstimated(word), false, word)
      assert.ok(lessonCard(word).translation.trim())
    }
    assert.ok(words.some(w => lessonCard(w).picture))
  }
  const selection = { profile: { level:6, placement:[], recent:[] }, placementWords, levelOf:wordLevel, delay:new Map() }
  const shown = new Set()
  for (const level of [6, 6, 5]) {
    const word = nextTarget([], pictures, shown, undefined, 0, selection)
    assert.equal(wordLevel(word), level)
    assert.ok(lessonCard(word).picture)
    shown.add(word)
  }
})
