import {
  ENGLISH_CURRICULUM_PATH, ENGLISH_MD_PATH, ENGLISH_PROGRESS_PATH,
  INTERVALS_DAYS, KNOWN_IDX, PROGRESS_HEADER,
  parseCurriculum, parseEnglishMd, parseProgressMd, progressLogEntry, serializeEnglishToMd, statusOf,
  type CurriculumEntry, type EnglishItem, type ProgressEntry,
} from './english-md.ts'

export type EnglishMemory = {
  readMemoryFile(path: string): Promise<string | null>
  writeMemoryFile(path: string, content: string): Promise<boolean>
  appendMemoryFile(path: string, text: string): Promise<boolean>
  listMemoryFiles?(dir: string): Promise<{ name: string }[]>
}

type Snapshot = { items: EnglishItem[]; curriculum: CurriculumEntry[]; progress: ProgressEntry[] }
type LocalMemory = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
const LEGACY_KEYS = ['yukai:english-history', 'kika:english-history']
const DAY = 86_400_000
const emptyStats = () => ({ newWords: 0, correct: 0, wrong: 0, reviewed: new Set<string>() })

// В браузере храним те же Markdown-снимки. В Electron источником остаётся папка памяти.
function browserMemory(storage: LocalMemory): EnglishMemory {
  const key = (path: string) => 'yukai:english:file:' + path
  return {
    async readMemoryFile(path) { return storage.getItem(key(path)) },
    async writeMemoryFile(path, content) {
      storage.setItem(key(path), content)
      return true
    },
    async appendMemoryFile(path, text) {
      const old = storage.getItem(key(path)) ?? ''
      storage.setItem(key(path), old + (old && !old.endsWith('\n') ? '\n' : '') + text + '\n')
      return true
    },
  }
}

async function readFiles(api: EnglishMemory) {
  const paths = [ENGLISH_MD_PATH, ENGLISH_CURRICULUM_PATH, ENGLISH_PROGRESS_PATH]
  const files = await Promise.all(paths.map(path => api.readMemoryFile(path)))
  // Старый Electron возвращает null и при ошибке чтения. Не затираем
  // существующий файл пустым снимком. Очередь повторит загрузку при следующем действии.
  if (api.listMemoryFiles && files.includes(null)) {
    const entries = await api.listMemoryFiles('english')
    const names = new Set(entries.map(entry => 'english/' + entry.name.toLowerCase()))
    const failed = paths.find((path, i) => files[i] === null && names.has(path))
    if (failed) throw Error('Cannot read ' + failed)
  }
  return files
}

function schedule(item: EnglishItem, index: number, now: number) {
  const days = INTERVALS_DAYS[index] ?? INTERVALS_DAYS[INTERVALS_DAYS.length - 1]
  return { ...item, reviewRequested: false, intervalIdx: index, nextReview: now + days * DAY, lastSeen: now }
}

// Ручной выбор не является ответом, поэтому не меняет статистику и дату показа.
function markKnown(item: EnglishItem) {
  if (statusOf(item) === 'known') return item
  return { ...item, intervalIdx: KNOWN_IDX, hard: false, reviewRequested: false }
}

// Состояние меняют команды урока. React только читает снимки, в том числе
// при повторных рендерах в StrictMode. Запись и счётчики не зависят от рендера.
export function createVocabulary() {
  let state: Snapshot = { items: [], curriculum: [], progress: [] }
  let stats = emptyStats()
  const listeners = new Set<() => void>()
  const pending: (() => void)[] = []
  let memory: EnglishMemory | undefined
  let loading: Promise<void> | undefined
  let ready = false
  let dirty = false
  let local: LocalMemory | undefined
  const migrating = new Set<string>()
  let hasLog = false
  const logs: string[] = []
  let writing: Promise<void> | undefined

  function publish(next: Snapshot) {
    state = next
    for (const listener of listeners) listener()
  }

  // За один ответ приходят и слова, и теги. Объединяем их перед отправкой
  // и не допускаем, чтобы медленный старый вызов IPC затёр новый снимок.
  function persist() {
    const api = memory
    if (!api || !ready) return Promise.resolve()
    if (writing) return writing
    writing = Promise.resolve().then(async () => {
      try {
        while (dirty || logs.length) {
          if (dirty) {
            const saved = state.items
            if (!await api.writeMemoryFile(ENGLISH_MD_PATH, serializeEnglishToMd(saved))) throw Error('vocabulary.md')
            dirty = saved !== state.items
            for (const key of migrating) local?.removeItem(key)
            migrating.clear()
          }
          if (logs.length) {
            const ok = hasLog
              ? await api.appendMemoryFile(ENGLISH_PROGRESS_PATH, logs[0])
              : await api.writeMemoryFile(ENGLISH_PROGRESS_PATH, PROGRESS_HEADER + logs[0] + '\n')
            if (!ok) throw Error('progress.md')
            hasLog = true
            logs.shift()
          }
        }
      } catch (error) {
        // Сохраняем очередь для повторной попытки при следующем действии.
        console.error('[english] save failed', error)
      } finally {
        writing = undefined
      }
    })
    return writing
  }

  function load(api?: EnglishMemory, storage?: LocalMemory) {
    if (loading) return loading
    local = storage
    memory = api ?? (storage && browserMemory(storage))
    loading = (async () => {
      if (memory) {
        const [md, curr, log] = await readFiles(memory)
        let items = parseEnglishMd(md ?? '')
        if (!md && storage) {
          const now = Date.now()
          const restored = new Map<string, EnglishItem>()
          for (const key of LEGACY_KEYS) {
            try {
              const raw = storage.getItem(key)
              if (!raw) continue
              const entries = JSON.parse(raw) as EnglishItem[]
              if (!Array.isArray(entries) || !entries.every(it => typeof it?.word === 'string' && it.word.trim())) continue
              for (const it of entries) {
                const word = it.word.trim().toLowerCase()
                const lastSeen = it.lastSeen ?? it.ts ?? now
                if ((restored.get(word)?.lastSeen ?? -1) >= lastSeen) continue
                restored.set(word, {
                  ts: it.ts ?? now, word, translation: it.translation,
                  correct: it.correct ?? 0, wrong: it.wrong ?? 0, streak: it.streak ?? 0,
                  lastSeen, hard: it.hard, intervalIdx: it.intervalIdx ?? 0, nextReview: it.nextReview ?? now,
                })
              }
              migrating.add(key)
            } catch (error) {
              console.error('[english] migration failed', error)
            }
          }
          items = [...restored.values()]
          dirty = migrating.size > 0
        }
        hasLog = !!log
        publish({ items, curriculum: parseCurriculum(curr ?? ''), progress: parseProgressMd(log ?? '') })
      }
      ready = true
      for (const action of pending.splice(0)) action()
      if (dirty) await persist()
    })().catch(error => {
      // Не перезаписываем словарь пустым снимком, если чтение не удалось.
      loading = undefined
      console.error('[english] load failed', error)
    })
    return loading
  }

  function run(action: () => void) {
    if (ready) return action()
    pending.push(action)
    if (!loading && memory) void load(memory, local)
  }

  function update(change: (items: Map<string, EnglishItem>, now: number) => void) {
    const now = Date.now()
    run(() => {
      const byWord = new Map(state.items.map(it => [it.word, it]))
      change(byWord, now)
      const items = [...byWord.values()]
      if (items.length === state.items.length && items.every((item, i) => item === state.items[i])) return
      dirty = true
      publish({ ...state, items: items.sort((a, b) => b.lastSeen - a.lastSeen) })
      void persist()
    })
  }

  function addWords(words: string[]) {
    if (!words.length) return
    update((byWord, now) => {
      for (const raw of words) {
        const word = raw.toLowerCase().trim()
        if (!word) continue
        const existing = byWord.get(word)
        if (existing) {
          byWord.set(word, { ...existing, lastSeen: now })
          continue
        }
        byWord.set(word, {
          ts: now, word, translation: state.curriculum.find(c => c.word === word)?.translation,
          correct: 0, wrong: 0, streak: 0, lastSeen: now, intervalIdx: 0, nextReview: now,
        })
        stats.newWords++
      }
    })
  }

  function setWordStatus(raw: string, action: 'known' | 'review') {
    const word = raw.trim().toLowerCase()
    update((byWord, now) => {
      const item = byWord.get(word)
      if (!item) return
      if (action === 'known') {
        byWord.set(word, markKnown(item))
      } else if (!item.reviewRequested || item.nextReview > now) {
        byWord.set(word, {
          ...item, reviewRequested: true, nextReview: now,
          intervalIdx: item.intervalIdx >= KNOWN_IDX ? 0 : item.intervalIdx,
        })
      }
    })
  }

  function applyTags(response: string) {
    const tags = [...response.matchAll(/\[(correct|assisted|wrong|hard|reset|easy|skip|delete|tr):\s*([a-z][a-z -]*?)(?:\s*=\s*([^\]]+))?\]/gi)]
    if (!tags.length) return
    update((byWord, now) => {
      const graded = new Set<string>()
      for (const [, rawType, rawWord, extra] of tags) {
        const type = rawType.toLowerCase()
        const word = rawWord.toLowerCase().trim()
        const item = byWord.get(word)
        if (!item) continue
        if (type === 'tr') {
          if (extra?.trim() && item.translation !== extra.trim()) byWord.set(word, { ...item, translation: extra.trim() })
        } else if (type === 'delete') {
          byWord.delete(word)
        } else if (type === 'reset') {
          byWord.set(word, { ...item, intervalIdx: 0, nextReview: now, streak: 0, hard: false, reviewRequested: false })
        } else if (type === 'easy') {
          byWord.set(word, schedule({ ...item, hard: false }, INTERVALS_DAYS.indexOf(30), now))
        } else if (type === 'skip') {
          byWord.set(word, markKnown(item))
        } else if (!graded.has(word)) {
          graded.add(word)
          stats.reviewed.add(word)
          const next = { ...item, streak: 0, reviewRequested: false }
          let index = 0
          if (type === 'correct') {
            if (statusOf(next) !== 'new') index = Math.min(item.intervalIdx + 1, KNOWN_IDX)
            next.correct++
            next.streak = item.streak + 1
            stats.correct++
          } else if (type === 'assisted') {
            next.assisted = (item.assisted ?? 0) + 1
          } else if (type === 'wrong') {
            next.wrong++
            stats.wrong++
          } else if (type === 'hard') {
            next.hard = true
          }
          byWord.set(word, schedule(next, index, now))
        }
      }
    })
  }

  function flushSession() {
    run(() => {
      // Сроки уже назначены в момент ответа. Закрытие панели их не переносит.
      if (stats.newWords || stats.reviewed.size) {
        const entry = progressLogEntry({ ...stats, reviewed: stats.reviewed.size })
        stats = emptyStats()
        if (memory) logs.push(entry)
        publish({ ...state, progress: [...state.progress, ...parseProgressMd(entry)] })
      }
      void persist()
    })
  }

  return {
    load, addWords, setWordStatus, applyTags, flushSession, persist,
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
