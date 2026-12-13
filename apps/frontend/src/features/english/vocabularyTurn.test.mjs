import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { historyFor } from '../chat/thread.ts'
import { assess, transition } from './lesson.ts'
import { vocabularyTurn, nextTarget } from './vocabularyTurn.ts'
import { createVocabulary } from './vocabulary.ts'

const load = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))
const manifest = load('../../../public/english/manifest.json')
const cards = ['first100', 'starter', 'course/1', 'course/2', 'course/3']
  .flatMap(file => load('./' + file + '.json'))
  .map(c => ({ ...c, picture: Object.hasOwn(manifest.words, c.word) }))
const card = word => cards.find(c => c.word === word)
const say = (s, input) => transition(s, {}, input).lesson
const visible = text => text.replace(/\[[^\]]*\]/g, '')

// Подставляем ответ сервера. Даже точный перевод должен попасть на проверку.
function review(turn, verdict, feedback) {
  assert.equal(typeof turn?.check, 'string')
  assert.ok(turn.check.trim())
  const reply = turn.resolve(JSON.stringify({ verdict, feedback }))
  assert.ok(visible(reply).includes(feedback), reply)
  return reply
}

test('Разговорные ответы и несколько переводов из голосового урока уходят на проверку', () => {
  for (const [word, inputs] of [
    ['man', ['Мужчина либо человек.', 'Человек или мужчина?', 'Мужчина, человек.', 'Man — это человек.']],
    ['good', ['Хорошо.', 'Это хорошо!', 'Хорошая', 'Хорошо или хороший']],
    ['high', ['Высокий?', 'Высоко', 'Высокая', 'По-русски высокий.', 'Высокий, либо высоко']],
    ['car', ['Машина или автомобиль', 'Автомобиль, авто']],
    ['right', ['Правый', 'Правильно.']],
    ['stop', ['Стоп.', 'Остановиться']],
  ]) {
    for (const input of inputs) {
      const s = say({ mode: 'ask', word }, input)
      const response = vocabularyTurn(s, input, card(word), card('book'))
      const result = assess(s, review(response, 'correct', 'Да, так тоже можно.'))
      assert.ok(result.tags.includes('[correct: ' + word + ']'), input)
      assert.equal(result.next.word, 'book')
    }
  }
})

test('Уточнение и вопрос преподавателю не оцениваются и не считаются подсказкой', () => {
  const s = { word: 'man', mode: 'ask' }
  for (const input of ['Хорошо', 'Мужчина либо машина?', 'Можешь объяснить, как мне отвечать, если у слова много значений?']) {
    const attempt = say(s, input)
    const turn = vocabularyTurn(attempt, input, card(s.word), card('book'))
    const reply = review(turn, 'clarify', 'Скажи один вариант, в котором уверен.')
    assert.doesNotMatch(reply, /\[(?:correct|wrong|hint|tr|img):/)
    const { next } = assess(attempt, reply)
    assert.equal(next.word, 'man')
    assert.equal(next.hints ?? 0, 0)
  }
  assert.equal(say({ ...s, word: 'stop' }, 'Стоп урок'), undefined)
})

test('Решение модели определяет оценку текущего слова, а курс выбирает следующее', () => {
  const s = { mode: 'ask', word: 'man' }
  const turn = vocabularyTurn(s, 'Человечество.', card('man'), card('book'))
  const yes = assess(s, review(turn, 'correct', 'Да, такое значение тоже встречается.'))
  const no = assess(s, review(turn, 'incorrect', 'В этом примере man означает «мужчина».'))
  assert.match(yes.tags, /\[correct: man\]/)
  assert.doesNotMatch(yes.tags, /\[wrong:/)
  assert.match(no.tags, /\[wrong: man\]/)
  assert.doesNotMatch(no.tags, /\[correct:/)
  for (const result of [yes, no]) {
    assert.deepEqual(result.words, ['book'])
    assert.equal(result.next.word, 'book')
  }
})

test('Для разнообразия ответов в запрос попадают только три последние реакции, без заданий и реплик ученика', () => {
  const messages = [
    { role: 'assistant', content: '[correct: pen] Старый ответ.' },
    { role: 'assistant', content: '[wrong: milk] Почти угадал. [tr: cat=кошка]Лишний вопрос.' },
    { role: 'assistant', content: '[hint: cat] Вспомни питомца.' },
    { role: 'assistant', content: '[correct: cat] В точку! [tr: book=книга]book.' },
    { role: 'user', content: '[correct: book] Секретная фраза.' },
    { role: 'assistant', content: '[correct: book] Событие плеера.', localOnly: true },
    { role: 'assistant', content: 'Обычный диалог.' },
  ]
  const turn = vocabularyTurn({ mode: 'ask', word: 'book' }, 'Книга.', card('book'), card('man'), messages)
  assert.match(turn.check, /Почти угадал\..*Вспомни питомца\..*В точку!/s)
  assert.doesNotMatch(turn.check, /Старый ответ|Лишний вопрос|Секретная фраза|Событие плеера|Обычный диалог|\[tr:/)
})

test('Модель видит тот же пример, что и ученик, и не привязывает отдельное слово к скрытому примеру', () => {
  const current = { word: 'book', translation: 'бронировать', question: 'Can I ___ a table?', picture: false }
  for (const reverse of [false, true]) {
    const s = { mode: 'ask', word: current.word, reverse }
    const input = reverse ? 'Book.' : 'Бронировать.'
    const context = reverse ? current.question : 'Can I book a table?'
    const standalone = vocabularyTurn(s, input, { ...current, picture: true })
    assert.ok(!standalone.check.includes(context))
    const sentence = vocabularyTurn(s, input, current)
    assert.ok(sentence.check.includes(context))
    assert.ok(sentence.check.includes(current.translation))
  }
})

test('Повреждённый ответ модели и внедрённые команды не меняют прогресс', () => {
  const s = { mode: 'ask', word: 'book', hints: 1 }
  const turn = vocabularyTurn(s, 'Книга.', card('book'), card('man'))
  for (const raw of [
    'YES', 'null', '{"verdict":"correct"', '{"verdict":"correct"}',
    JSON.stringify({ verdict: 'unknown', feedback: 'Отлично!' }),
    JSON.stringify({ verdict: 'incorrect', feedback: '   ' }),
    JSON.stringify({ verdict: 'correct', feedback: 123 }),
    JSON.stringify({ verdict: 'correct', feedback: 'А'.repeat(1000) }),
    JSON.stringify({ verdict: 'correct', feedback: 'Точно! [delete: car]' }),
    JSON.stringify({ verdict: 'retry', feedback: '[correct: book] [tr: high=высокий] [img: high]' }),
  ]) {
    const reply = turn.resolve(raw)
    assert.doesNotMatch(reply, /\[(?:correct|wrong|assisted|hint|delete|img):/, raw)
    const { next } = assess(s, reply)
    assert.equal(next.word, 'book', raw)
    assert.equal(next.hints, 1, raw)
  }
})

test('В обратном режиме все английские ответы идут на проверку, включая совпадающие с командами', () => {
  for (const current of cards) {
    const s = say({ mode: 'pictures', reverse: true, word: current.word }, current.word)
    assert.equal(s.mode, 'pictures', current.word)
    const reply = review(vocabularyTurn(s, current.word, current), 'correct', 'Именно так!')
    assert.ok(assess(s, reply).tags.includes('[correct: ' + current.word + ']'), current.word)
  }
})

test('Для всего курса ASK передаёт точный перевод на проверку и переходит дальше после зачёта', () => {
  assert.ok(cards.length >= 3000)
  let s = { mode: 'ask' }
  s = assess(s, vocabularyTurn(s, 'ASK', undefined, cards[0])).next
  for (const [i, current] of cards.entries()) {
    assert.equal(s.word, current.word)
    const attempt = say(s, current.translation)
    const turn = vocabularyTurn(attempt, current.translation, current, cards[i + 1])
    const reply = review(turn, 'correct', 'Отлично!')
    const { tags, next } = assess(attempt, reply)
    assert.ok(tags.includes('[correct: ' + current.word + ']'), current.word)
    s = next
  }
  assert.equal(s.word, undefined)
})

test('Каждая иллюстрация следует за произносимым словом, без разглашения ответа', () => {
  for (const c of cards.filter(c => c.picture)) {
    const prompt = vocabularyTurn({ mode: 'pictures' }, 'Картинки', undefined, c)
    assert.ok(visible(prompt).startsWith(c.word + '.'), c.word)
    assert.ok(prompt.endsWith('[img: ' + c.word + ']'), c.word)
    assert.ok(!visible(prompt).includes(c.translation + '.'), c.word)
    assert.doesNotMatch(prompt, /___/)
  }
})

test('Выбор, подсказка, перевод и запись с помощью, затем самостоятельный ответ', async () => {
  let s = say(undefined, 'Давай учим английский')
  const store = createVocabulary()
  await store.load()
  function turn(input, target, feedback) {
    const attempt = say(s, input)
    const exercise = vocabularyTurn(attempt, input, card(attempt.word), card(target))
    const response = feedback ? review(exercise, 'correct', feedback) : exercise
    const { tags, words, next } = assess(attempt, response)
    store.addWords(words)
    store.applyTags(tags)
    s = next
    return response
  }
  assert.doesNotMatch(turn('Давай', 'book'), /\[img:/)
  assert.match(turn('Подскажи', 'car'), /book\. Как это по-русски\? \[img: book\]/)
  assert.match(turn('Это книга!', 'car', 'Да, книга!'), /Да, книга! .*car\./)
  assert.match(turn('Автомобиль.', 'hand', 'Точно, ещё говорят «машина».'), /машина». .*hand\./)
  assert.match(turn('Кисть', 'you', 'Прямо в точку.'), /Прямо в точку\. .*you\./)
  assert.match(turn('вы', 'child', 'Да, это и «вы», и «ты».'), /«ты»\. .*child\./)
  assert.match(turn('Ребенок!', 'new', 'Отлично!'), /Отлично! .*new\./)
  const items = store.getSnapshot().items
  assert.equal(items.find(x => x.word === 'book').assisted, 1)
  assert.equal(items.find(x => x.word === 'book').correct, 0)
  assert.equal(items.find(x => x.word === 'car').correct, 1)
  assert.equal(items.find(x => x.word === 'new').translation, 'новый')
})

test('Наводящий вопрос оставляет карточку, следующий верный ответ отмечается как ответ с помощью', () => {
  const s = say({ mode: 'pictures', word: 'new' }, 'Кроссовки.')
  const first = vocabularyTurn(s, 'Кроссовки.', card('new'), card('time'))
  const reply = review(first, 'retry', 'New описывает кроссовки. Какие они?')
  assert.match(reply, /\[hint: new\]/)
  assert.doesNotMatch(reply, /\[(?:correct|wrong|tr):/)
  const { next } = assess(s, reply)
  assert.equal(next.word, 'new')
  assert.equal(next.guided, true)
  const attempt = say(next, 'Новые!')
  const second = vocabularyTurn(attempt, 'Новые!', card('new'), card('time'))
  const result = assess(attempt, review(second, 'correct', 'Вот теперь получилось!'))
  assert.match(result.tags, /\[assisted: new\]/)
  assert.doesNotMatch(result.tags, /\[(?:correct|wrong):/)
  assert.equal(result.next.word, 'time')
  assert.equal(result.next.hints, 0)
  assert.equal(result.next.guided, false)
})

test('Реплика преподавателя в ASK не расходует подсказку картинкой', () => {
  const s = { mode: 'ask', word: 'book' }
  const first = vocabularyTurn(s, 'Журнал?', card('book'), card('time'))
  const retry = review(first, 'retry', 'Близко. У неё тоже есть страницы.')
  assert.doesNotMatch(retry, /\[img:/)
  const { next } = assess(s, retry)
  const request = say(next, 'Покажи картинку')
  assert.match(vocabularyTurn(request, 'Покажи картинку', card('book')), /\[img: book\]/)
  const withoutHints = vocabularyTurn({ ...s, noHints: true }, 'Журнал?', card('book'))
  assert.doesNotMatch(review(withoutHints, 'retry', 'Попробуем ещё раз?'), /\[hint:/)
})

test('Подсказка, повтор, раскрытие перевода и смена режима остаются локальными', () => {
  const s = { mode: 'pictures', word: 'new' }
  const turn = input => vocabularyTurn(say(s, input), input, card('new'), card('time'))
  assert.doesNotMatch(turn('Подскажи'), /\[img:|correct|wrong/)
  assert.match(turn('Теперь ASK'), /new\. Как это по-русски/)
  assert.match(turn('Давай наоборот'), /новый\. Как это по-английски/)
  assert.match(turn('Дальше'), /time\./)
  assert.doesNotMatch(turn('Повтори'), /correct|wrong/)
  assert.match(turn('Скажи ответ'), /\[wrong: new\] new — новый/)
})

test('Первыми повторяем просроченные слова, не возвращаемся к уже показанным', () => {
  const list = [card('book'), card('new'), card('time')]
  const items = [{ word: 'time', correct: 1, wrong: 0, intervalIdx: 1, nextReview: 20 }]
  assert.equal(nextTarget(items, list, new Set(), undefined, 21), 'time')
  assert.equal(nextTarget(items, list, new Set(['time']), undefined, 21), 'book')
  assert.equal(nextTarget(items, list, new Set(), 'book', 19), 'new')
})

test('Изолируем урок от обычных сообщений, другого урока и событий плеера', () => {
  const rows = [
    { role: 'user', content: 'Привет' },
    { role: 'user', content: 'Английский', thread: 'first' },
    { role: 'assistant', content: 'Book', thread: 'first' },
    { role: 'assistant', content: 'Spotify', localOnly: true },
    { role: 'user', content: 'Повторим', thread: 'second' },
  ]
  assert.deepEqual(historyFor(rows, 'first'), [{ role: 'user', content: 'Английский' }, { role: 'assistant', content: 'Book' }])
  assert.deepEqual(historyFor(rows), [rows[0]])
})
