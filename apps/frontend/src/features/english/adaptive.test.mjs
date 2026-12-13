import test from 'node:test'
import assert from 'node:assert/strict'
import { adjustLevel, afterAnswer, cefrLabel, maxLevel, parseProfile, placementSize, practiceCommand, startPlacement, targetLevel } from './adaptive.ts'
import * as course from './course/catalog.ts'
import { assess, transition } from './lesson.ts'
import { practiceTurn, preparePractice } from './practice.ts'
import { createVocabulary } from './vocabulary.ts'
import { nextTarget } from './vocabularyTurn.ts'

const { curriculum } = course

test('Весь стартовый тест в ASK и Картинках, продолжение после перезапуска и первое слово своего уровня', async () => {
  for (const [mode, verdict, expected] of [['ask', 'correct', maxLevel], ['pictures', 'incorrect', 1]]) {
    let profile = startPlacement()
    let state = { mode }
    const store = createVocabulary()
    await store.load()
    const shown = new Set()
    for (let i = 0; i <= placementSize; i++) {
      const { session, notice } = preparePractice(state, profile)
      const turn = practiceTurn(session, 'ответ', course, store.getSnapshot().items, shown, new Map(), [], notice)
      const reply = i === 0 ? turn : turn.resolve(JSON.stringify({ verdict, feedback: 'Проверено.' }))
      assert.equal(reply.includes('[img:'), mode === 'pictures')
      const result = assess(session, reply)
      if (i === 0) assert.match(reply, /15 слов/)
      if (i > 0) profile = afterAnswer(profile, state.word, course.levelOf(state.word), result.grade)
      store.addWords(result.words)
      store.applyTags(result.tags)
      state = { ...result.next, profile }
      assert.ok(state.word)
      assert.equal(course.levelOf(state.word), targetLevel(profile))
      assert.ok(!shown.has(state.word))
      shown.add(state.word)
      if (i === 6) {
        profile = parseProfile(JSON.stringify(profile))
        state = { mode }
        shown.clear()
        const restart = preparePractice(state, profile)
        const resumed = practiceTurn(restart.session, 'ASK', course, store.getSnapshot().items, shown, new Map(), [], restart.notice)
        assert.match(resumed, /Осталось заданий — 9/)
        const next = assess(restart.session, resumed).next
        assert.ok(!profile.placement.some(t => t.word === next.word))
        state = next
        shown.add(state.word)
      }
      if (i < placementSize) assert.equal(profile.placement.length, i)
      else assert.match(reply, new RegExp('Проверка закончена. Уровень лексики ' + cefrLabel(expected)))
    }
    assert.equal(profile.level, expected)
    assert.equal(profile.placement, null)
    assert.deepEqual(parseProfile(JSON.stringify(profile)), profile)
    assert.equal(store.getSnapshot().items.filter(c => c.correct + c.wrong > 0).length, 15)
  }
})

test('Переспрос, подсказка, повтор и дубли не увеличивают число оценок', () => {
  const profile = startPlacement()
  const s = { mode: 'ask', word: 'bridge', profile }
  const turn = practiceTurn(s, 'Что?', course, [], new Set(), new Map(), [])
  for (const verdict of ['retry', 'clarify']) {
    const reply = turn.resolve(JSON.stringify({ verdict, feedback: 'Попробуй ещё раз.' }))
    const result = assess(s, reply)
    assert.equal(result.next.word, s.word)
    assert.equal(result.grade, undefined)
    assert.equal(result.next.profile.placement.length, 0)
  }
  const attempt = transition(s, {}, 'Подскажи').lesson
  const hint = practiceTurn(attempt, 'Подскажи', course, [], new Set(), new Map(), [])
  assert.match(hint, /\[img: bridge\]/)
  const next = assess(attempt, hint).next
  const reply = practiceTurn(next, 'мост', course, [], new Set(), new Map(), [])
  const { grade } = assess(next, reply.resolve(JSON.stringify({ verdict: 'correct', feedback: 'Да.' })))
  assert.equal(grade, 'assisted')
  const p = afterAnswer(profile, 'bridge', 2, grade)
  assert.deepEqual(p.placement, [{word:'bridge', independent:false}])
  assert.equal(afterAnswer(p, 'bridge', 2, 'correct'), p)
})

test('Самостоятельные ответы повышают сложность, ошибки и помощь понижают, лёгкое повторение не влияет', () => {
  let p = adjustLevel(startPlacement(), 'skip')
  assert.equal(p.placement, null)
  for (let i = 0; i < 4; i++) p = afterAnswer(p, 'book', 1, 'correct')
  assert.equal(p.level, 2)
  for (let i = 0; i < 4; i++) p = afterAnswer(p, 'bridge', 2, 'correct')
  assert.equal(p.level, 3)
  for (const grade of ['wrong', 'correct', 'assisted']) p = afterAnswer(p, 'repair', 3, grade)
  assert.equal(p.level, 2)
  assert.equal(adjustLevel({ ...p, level: 5 }, 'harder').level, 6)
  assert.equal(adjustLevel({ ...p, level: 6 }, 'harder').level, 6)
  assert.equal(adjustLevel({ ...p, level: 1 }, 'easier').level, 1)
  assert.deepEqual(adjustLevel(p, 'start'), startPlacement())
  for (const raw of [null, '{', '{"level":9}', '{"level":3,"recent":[],"placement":[false]}']) {
    assert.deepEqual(parseProfile(raw), startPlacement())
  }
})

test('Ручное повышение сразу даёт более сложное слово, затем возвращаются повторы', () => {
  const p = adjustLevel(startPlacement(), 'skip')
  const { session, notice } = preparePractice({ mode: 'ask', profile:p, word:'bridge' }, p, 'harder')
  const due = [{ word:'book', correct:2, wrong:0, intervalIdx:1, nextReview:1 }]
  const reply = practiceTurn(session, 'сложнее', course, due, new Set(['bridge']), new Map(), [], notice, 'harder')
  assert.match(reply, /Уровень лексики B1/)
  const { next, grade } = assess(session, reply)
  assert.equal(grade, undefined)
  assert.equal(course.levelOf(next.word), 3)
  const second = practiceTurn(next, 'ответ', course, due, new Set([next.word]), new Map(), [])
  assert.match(second.resolve(JSON.stringify({ verdict:'correct', feedback:'Да.' })), /\[tr: book=/)
})

test('Ручной возврат на повтор преодолевает ограничение одного показа только после паузы', async () => {
  const store = createVocabulary()
  await store.load()
  store.addWords(['bridge'])
  store.setWordStatus('bridge','known')
  const shown = new Set(['bridge'])
  const delay = new Map()
  const options = { ...course, profile:adjustLevel(startPlacement(),'skip'), delay }
  const pick = () => nextTarget(store.getSnapshot().items, curriculum, shown, '', Date.now(), options)
  assert.notEqual(pick(), 'bridge')
  store.setWordStatus('bridge','review')
  delay.set('bridge', 3)
  assert.notEqual(pick(), 'bridge')
  delay.clear()
  assert.equal(pick(), 'bridge')
  store.applyTags('[correct: bridge]')
  assert.notEqual(pick(), 'bridge')
})

test('Голосовое управление работает в уроке, не перехватывает обычный чат и ответы ученика', () => {
  const lesson = { mode: 'ask', word: 'bridge' }
  for (const [input, action] of [
    ['Давай сложнее!', 'harder'], ['слишком легко', 'harder'], ['давай попроще', 'easier'],
    ['Я уже знаю это слово.', 'known'], ['Я это уже знаю', 'known'], ['На повтор', 'review'], ['Повторить', 'review'],
    ['Определи мой уровень', 'start'], ['Определить уровень лексики', 'start'], ['Пропусти тест', 'skip'],
  ]) assert.equal(practiceCommand(input, lesson), action)
  assert.equal(practiceCommand('Проверь мой уровень английского'), 'start')
  assert.equal(practiceCommand('Давай сложнее'), undefined)
  assert.equal(practiceCommand('Повтори', lesson), undefined)
  assert.equal(practiceCommand('Давай сложнее', { mode:'dialogue' }), undefined)
  for (const c of curriculum) {
    assert.equal(practiceCommand(c.word, { mode:'pictures', reverse:true, word:c.word }), undefined, c.word)
    assert.equal(practiceCommand(course.lessonCard(c.word).translation, { mode:'ask', word:c.word }), undefined, c.word)
  }
})
