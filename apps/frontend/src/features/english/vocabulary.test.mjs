import test from 'node:test'
import assert from 'node:assert/strict'
import { createVocabulary } from './vocabulary.ts'
import {
  ENGLISH_MD_PATH, ENGLISH_CURRICULUM_PATH, ENGLISH_PROGRESS_PATH,
  parseEnglishMd, parseProgressMd, serializeEnglishToMd, statusOf,
} from './english-md.ts'

const DAY = 86_400_000
function fakeMemory() {
  const files = new Map()
  return {
    files,
    async readMemoryFile(path) { return files.get(path) ?? null },
    async writeMemoryFile(path, text) { files.set(path, text); return true },
    async appendMemoryFile(path, text) { files.set(path, files.get(path) + text + '\n'); return true },
  }
}

function fakeStorage() {
  const values = new Map()
  return {
    getItem(key) { return values.get(key) ?? null },
    setItem(key, value) { values.set(key, value) },
    removeItem(key) { values.delete(key) },
  }
}

test('Без Electron словарь, повторы и обе сессии доступны после перезапуска браузера', async () => {
  const storage = fakeStorage()
  const store = createVocabulary()
  await store.load(undefined, storage)
  store.addWords(['time', 'book'])
  store.applyTags('[correct: time][tr: time=время]')
  store.setWordStatus('book', 'review')
  store.flushSession()
  await store.persist()
  const again = createVocabulary()
  await again.load(undefined, storage)
  assert.equal(again.getSnapshot().items.find(it => it.word === 'book').reviewRequested, true)
  assert.equal(again.getSnapshot().items.find(it => it.word === 'time').translation, 'время')
  again.applyTags('[wrong: book]')
  again.flushSession()
  await again.persist()
  const last = createVocabulary()
  await last.load(undefined, storage)
  assert.deepEqual(last.getSnapshot().progress.map(p => [p.newWords, p.correct, p.wrong]), [[2, 1, 0], [0, 0, 1]])
  assert.equal(last.getSnapshot().items.find(it => it.word === 'book').wrong, 1)
})

test('При ошибке чтения Electron не теряет словарь и журнал, даже если IPC вернул null', async t => {
  const error = t.mock.method(console, 'error', () => {})
  for (const unreadable of [ENGLISH_MD_PATH, ENGLISH_PROGRESS_PATH]) {
    const api = fakeMemory()
    const before = createVocabulary()
    await before.load(api)
    before.addWords(['dog'])
    before.applyTags('[correct: dog]')
    before.flushSession()
    await before.persist()
    const initialFiles = new Map(api.files)
    api.listMemoryFiles = async folder => {
      assert.equal(folder, 'english')
      return [{ name: 'Vocabulary.md' }, { name: 'progress.md' }]
    }
    const read = api.readMemoryFile
    api.readMemoryFile = async path => path === unreadable ? null : read(path)
    const store = createVocabulary()
    const loading = store.load(api)
    store.addWords(['water'])
    store.flushSession()
    await loading
    await store.persist()
    assert.deepEqual(api.files, initialFiles)
    api.readMemoryFile = read
    store.applyTags('[correct: water]')
    await store.load(api)
    await store.persist()
    const words = parseEnglishMd(api.files.get(ENGLISH_MD_PATH))
    assert.deepEqual(words.map(it => it.word).sort(), ['dog', 'water'])
    assert.equal(words.find(it => it.word === 'water').correct, 1)
    assert.equal(parseProgressMd(api.files.get(ENGLISH_PROGRESS_PATH)).length, 2)
  }
  assert.equal(error.mock.callCount(), 2)
})

test('Оба старых ключа объединяются и удаляются только после успешной записи в память Electron', async t => {
  t.mock.method(console, 'error', () => {})
  const api = fakeMemory()
  const storage = fakeStorage()
  storage.setItem('kika:english-history', JSON.stringify([{ word: 'dog' }, { word: 'Book', ts: 1 }]))
  storage.setItem('yukai:english-history', JSON.stringify([{ word: 'book', ts: 2, correct: 2 }, { word: 'cat' }]))
  const write = api.writeMemoryFile
  api.writeMemoryFile = async () => false
  const store = createVocabulary()
  await store.load(api, storage)
  assert.ok(storage.getItem('kika:english-history'))
  assert.ok(storage.getItem('yukai:english-history'))
  api.writeMemoryFile = write
  await store.persist()
  const words = parseEnglishMd(api.files.get(ENGLISH_MD_PATH))
  assert.deepEqual(words.map(it => it.word).sort(), ['book', 'cat', 'dog'])
  assert.equal(words.find(it => it.word === 'book').correct, 2)
  assert.equal(storage.getItem('kika:english-history'), null)
  assert.equal(storage.getItem('yukai:english-history'), null)
})

test('Повторный mount и ранние команды сохраняют старые слова и один результат', async t => {
  const api = fakeMemory()
  api.files.set(ENGLISH_CURRICULUM_PATH, '- time — время')
  api.files.set(ENGLISH_MD_PATH, serializeEnglishToMd([{
    word: 'dog', ts: 1, lastSeen: 1, correct: 1, wrong: 0, streak: 1, nextReview: 2, intervalIdx: 0,
  }]))
  const read = t.mock.method(api, 'readMemoryFile')
  const write = t.mock.method(api, 'writeMemoryFile')
  const store = createVocabulary()
  const loading = store.load(api)
  store.flushSession()
  assert.equal(loading, store.load(api))
  store.addWords(['Time', 'time'])
  store.applyTags('[correct: time][correct: time]')
  await loading
  assert.equal(read.mock.callCount(), 3)
  assert.equal(write.mock.callCount(), 1)
  assert.deepEqual(store.getSnapshot().items.map(it => it.word), ['time', 'dog'])
  assert.equal(store.getSnapshot().items[0].translation, 'время')
  assert.equal(store.getSnapshot().items[0].correct, 1)
  store.flushSession()
  store.flushSession()
  await store.persist()
  const progress = parseProgressMd(api.files.get(ENGLISH_PROGRESS_PATH))
  assert.equal(progress.length, 1)
  assert.equal(progress[0].newWords, 1)
  assert.equal(progress[0].reviewed, 1)
  assert.equal(progress[0].correct, 1)
})

test('Срок отсчитывается от ответа и сохраняется при переводе, закрытии и перезапуске', async t => {
  const api = fakeMemory()
  const store = createVocabulary()
  await store.load(api)
  const start = Date.UTC(2026, 4, 27, 14, 30)
  let now = start
  t.mock.method(Date, 'now', () => now)
  store.addWords(['key'])
  store.applyTags('[correct: key]')
  assert.equal(store.getSnapshot().items[0].nextReview, start + DAY)
  now += 1800_000
  store.applyTags('[tr: key=ключ | клавиша]')
  store.flushSession()
  await store.persist()
  const restored = createVocabulary()
  await restored.load(api)
  const [key] = restored.getSnapshot().items
  assert.equal(key.translation, 'ключ | клавиша')
  assert.equal(key.nextReview, start + DAY)
  assert.equal(key.lastSeen, start)
  restored.applyTags('[correct: key]')
  assert.equal(restored.getSnapshot().items[0].nextReview, now + 3 * DAY)
  restored.applyTags('[assisted: key]')
  assert.equal(restored.getSnapshot().items[0].nextReview, now + DAY)
  assert.equal(restored.getSnapshot().items[0].assisted, 1)
  assert.equal(restored.getSnapshot().items[0].streak, 0)
})

test('Состояние hard и easy сохраняется даже до первого самостоятельного ответа', async () => {
  const api = fakeMemory()
  const store = createVocabulary()
  await store.load(api)
  store.addWords(['book', 'word'])
  store.applyTags('[hard: book][easy: word][tr: word=слово]')
  await store.persist()
  const restored = parseEnglishMd(api.files.get(ENGLISH_MD_PATH))
  assert.equal(restored.find(c => c.word === 'book').hard, true)
  assert.equal(restored.find(c => c.word === 'word').intervalIdx, 4)
  assert.deepEqual(restored.map(statusOf), ['learning', 'learning'])
})

test('«Уже знаю» и skip не создают фиктивные ответы, новые слова или записи в отчёте', async () => {
  const api = fakeMemory()
  const entry = { ts: 1, lastSeen: 1, correct: 0, wrong: 0, streak: 0, intervalIdx: 0, nextReview: 1 }
  api.files.set(ENGLISH_MD_PATH, serializeEnglishToMd([
    { ...entry, word: 'book', translation: 'книга', hard: true, wrong: 2, assisted: 1, correct: 1, streak: 1 },
    { ...entry, word: 'pen' },
  ]))
  const store = createVocabulary()
  const loaded = store.load(api)
  store.setWordStatus('  Book ', 'known')
  await loaded
  store.applyTags('[skip: pen]')
  const snapshot = store.getSnapshot()
  assert.deepEqual(snapshot.items.map(statusOf), ['known', 'known'])
  store.setWordStatus('unknown', 'review')
  store.setWordStatus('unknown', 'known')
  store.setWordStatus('book', 'known')
  assert.equal(store.getSnapshot(), snapshot)
  store.flushSession()
  await store.persist()
  assert.equal(api.files.has(ENGLISH_PROGRESS_PATH), false)
  const restored = createVocabulary()
  await restored.load(api)
  const items = restored.getSnapshot().items
  assert.deepEqual(items.map(statusOf), ['known', 'known'])
  assert.deepEqual(items.map(it => [it.word, it.correct, it.wrong, it.streak, it.assisted, it.lastSeen]), [
    ['book', 1, 2, 1, 1, 1],
    ['pen', 0, 0, 0, 0, 1],
  ])
  assert.equal(items[0].translation, 'книга')
})

test('Ручной повтор доступен сразу, переживает перезапуск и снимается при ответе', async t => {
  const api = fakeMemory()
  let now = Date.UTC(2026, 9, 7)
  t.mock.method(Date, 'now', () => now)
  const store = createVocabulary()
  await store.load(api)
  store.addWords(['new', 'known', 'learning', 'other'])
  store.applyTags('[correct: known][easy: learning][correct: other]')
  store.setWordStatus('known', 'known')
  const other = store.getSnapshot().items.find(it => it.word === 'other')
  now += 1234
  const requested = now
  for (const word of ['new', 'known', 'learning']) store.setWordStatus(word, 'review')
  assert.equal(store.getSnapshot().items.find(it => it.word === 'other'), other)
  await store.persist()
  now += 5555
  const again = createVocabulary()
  await again.load(api)
  const item = word => again.getSnapshot().items.find(it => it.word === word)
  for (const word of ['new', 'known', 'learning']) {
    assert.equal(statusOf(item(word)), 'learning')
    assert.equal(item(word).nextReview, requested)
    assert.equal(item(word).reviewRequested, true)
  }
  assert.equal(item('known').correct, 1)
  assert.equal(item('known').streak, 1)
  assert.equal(item('learning').intervalIdx, 4)
  again.applyTags('[correct: new][assisted: known][wrong: learning]')
  await again.persist()
  for (const it of parseEnglishMd(api.files.get(ENGLISH_MD_PATH)).filter(it => it.word !== 'other')) {
    assert.equal(it.nextReview, now + DAY)
    assert.equal(it.reviewRequested, false)
  }
  assert.equal(item('new').correct, 1)
  assert.equal(item('known').assisted, 1)
  assert.equal(item('learning').wrong, 1)
})

test('Пока IPC занят, новые слова и обе записи прогресса остаются в очереди', async () => {
  const api = fakeMemory()
  const store = createVocabulary()
  await store.load(api)
  const gate = Promise.withResolvers()
  const write = api.writeMemoryFile
  let calls = 0
  api.writeMemoryFile = async (path, text) => {
    if (++calls === 1) await gate.promise
    return write(path, text)
  }
  store.addWords(['book'])
  store.applyTags('[wrong: book]')
  store.flushSession()
  await Promise.resolve()
  store.addWords(['hand'])
  store.applyTags('[correct: hand]')
  store.flushSession()
  await Promise.resolve()
  assert.equal(calls, 1)
  gate.resolve()
  await store.persist()
  assert.equal(parseEnglishMd(api.files.get(ENGLISH_MD_PATH)).length, 2)
  const journal = parseProgressMd(api.files.get(ENGLISH_PROGRESS_PATH))
  assert.equal(journal.length, 2)
  assert.equal(journal[0].wrong, 1)
  assert.equal(journal[1].correct, 1)
})

test('После отказа IPC повторная запись сохраняет слова и статистику ровно один раз', async t => {
  const api = fakeMemory()
  const store = createVocabulary()
  await store.load(api)
  const write = api.writeMemoryFile
  api.writeMemoryFile = async () => false
  const error = t.mock.method(console, 'error', () => {})
  store.addWords(['time'])
  store.flushSession()
  await store.persist()
  assert.equal(error.mock.callCount(), 1)
  api.writeMemoryFile = write
  store.flushSession()
  await store.persist()
  assert.equal(parseEnglishMd(api.files.get(ENGLISH_MD_PATH))[0].word, 'time')
  assert.equal(parseProgressMd(api.files.get(ENGLISH_PROGRESS_PATH)).length, 1)
})
