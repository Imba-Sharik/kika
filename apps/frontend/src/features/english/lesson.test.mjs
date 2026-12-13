import test from 'node:test'
import assert from 'node:assert/strict'
import { assess, modes, preferences, transition } from './lesson.ts'
import { parseEnglishMd, serializeEnglishToMd, statusOf } from './english-md.ts'

import { vocabularyTurn } from './vocabularyTurn.ts'

const say = (text, current, defaults = {}) => transition(current, defaults, text)

test('Просьба говорить на английском с подсказками не включает картинки сразу', () => {
  const start = say('Давай учим английский').lesson
  const { lesson } = say('Ты будешь на английском говорить, а я буду просить подсказки в виде картинки', start)
  assert.equal(lesson.language, 'English')
  assert.equal(lesson.mode, 'ask')
  assert.equal(lesson.intent, 'prompt')
})

test('Карточка time, ответ Time? и новая карточка после русского перевода', () => {
  const time = { picture: true, word: 'time', translation: 'время', question: 'What ___ is it?' }
  const book = { picture: true, word: 'book', translation: 'книга', question: 'Read a ___.' }
  const s = { mode: 'pictures' }
  const isCard = w => ['time', 'book'].includes(w)
  for (const text of ['[img: time]', '[tr: word=время][img: time]']) {
    const first = assess(s, text, isCard)
    assert.deepEqual(first.words, ['time'])
    const echo = vocabularyTurn(first.next, 'Time?', time, book).resolve(JSON.stringify({
      verdict: 'clarify', feedback: 'Ты повторил слово. А как оно переводится?',
    }))
    const waiting = assess(first.next, echo, isCard)
    assert.doesNotMatch(echo, /correct|wrong|hint/)
    assert.match(echo, /Ты повторил слово/)
    assert.equal(waiting.next.word, 'time')
    assert.equal(waiting.next.hints, 0)
    const reply = vocabularyTurn(waiting.next, 'Время!', time, book).resolve(JSON.stringify({
      verdict: 'correct', feedback: 'Точно, время!',
    }))
    assert.match(reply, /\[img: book\]/)
    const next = assess(waiting.next, reply, isCard)
    assert.match(next.tags, /\[correct: time\]/)
    assert.equal(next.next.word, 'book')
    assert.match(vocabularyTurn(s, 'Давай.', undefined, book), /book\. Как это по-русски/)
    assert.match(vocabularyTurn(say('Покажи слово', first.next).lesson, 'Покажи слово', time, book), /time\. Как это по-русски/)
  }
})

test('Старая ошибочная запись word=время и настоящее слово word', () => {
  const data = '| word | translation | interval | next_review | progress | last_seen |\n| word | время | - | - | new | - |\n| word | слово | - | - | new | - |'
  assert.deepEqual(parseEnglishMd(data).map(c => c.word), ['time', 'word'])
})

test('Урок включается явно, закрывается голосом и поддерживает все кнопки', () => {
  assert.equal(say('Как дела?'), undefined)
  const { lesson } = say('Юкай, давай поучим английский!')
  assert.ok(lesson.choose)
  for (const mode of modes) assert.equal(say('English lesson: ' + mode).lesson.mode, mode)
  assert.equal(say('Закончим урок.', lesson).lesson, undefined)
})

test('Настройки на один урок не меняют сохранённый режим', () => {
  const { lesson, save } = say('Всегда начинай с картинок', { mode: 'ask', word: 'key' })
  assert.equal(lesson.mode, 'pictures')
  const next = say('А теперь представь, что мы в ресторане.', lesson)
  assert.equal(next.lesson.mode, 'dialogue')
  assert.equal(next.lesson.word, 'key')
  assert.equal(next.save, undefined)
  assert.equal(say('Поменяем формат', lesson).lesson.choose, true)
  assert.equal(say('Давай английский', undefined, preferences(JSON.stringify(save))).lesson.mode, 'pictures')
  assert.equal(say('Объясняй ошибки на русском', lesson).lesson.language, 'Russian')
  assert.equal(say('Слишком легко, давай без подсказок', lesson).lesson.noHints, true)
  assert.equal(say('I ask you', lesson).lesson.mode, 'pictures')
})

test('Подсказка относится к одному слову и переживает смену режима', () => {
  const { next } = assess({ mode: 'ask' }, '[tr: key=ключ] Как будет ключ?')
  const helped = say('Покажи картинку', next).lesson
  const switched = say('Теперь диалог', helped).lesson
  const prompt = assess(switched, '[correct: key]')
  assert.equal(prompt.tags, '')
  assert.equal(prompt.next.word, 'key')
  const result = assess(say('Key', prompt.next).lesson, '[correct: key][tr: apple=яблоко]')
  assert.equal(result.tags, '[assisted: key][tr: apple=яблоко]')
  assert.equal(assess(result.next, '[correct: apple]').tags, '[correct: apple]')
  assert.equal(assess(result.next, '[wrong: key]').tags, '')
})

test('Словарь сохраняет результаты с подсказкой и старые записи', () => {
  const row = { ts: 1, word: 'key', lastSeen: 1, correct: 0, wrong: 0, streak: 0, intervalIdx: 0, nextReview: 1, assisted: 2 }
  const [a,b] = parseEnglishMd(serializeEnglishToMd([row, { ...row, word: 'chair', assisted: 0, correct: 3 }]))
  assert.equal(a.assisted, 2)
  assert.equal(statusOf(a), 'learning')
  assert.equal(b.correct, 3)
  assert.equal(b.assisted, 0)
})

test('Прогресс 3000 слов переживает запись и загрузку', () => {
  const rows = Array.from({ length: 3000 }, (_, i) => ({
    ts: 1, word: 'word' + i, lastSeen: 1, correct: i, wrong: 0, streak: 1, intervalIdx: 1, nextReview: 1, assisted: i % 3,
  }))
  const restored = parseEnglishMd(serializeEnglishToMd(rows))
  assert.equal(restored.length, 3000)
  assert.equal(restored[2999].assisted, 2)
  assert.equal(restored[2999].correct, 2999)
})
