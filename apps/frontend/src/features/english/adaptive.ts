import { normalizeAnswer, type Lesson } from './lesson.ts'
import { cefrBands } from './course/levels.ts'

export const adaptiveKey = 'yukai:english:adaptive:v1'
export const placementSize = 15
export const maxLevel = cefrBands.length
export const cefrLabel = (level: number) => cefrBands[level - 1]
export type WordAction = 'known' | 'review'
export type PracticeAction = WordAction | 'start' | 'skip' | 'harder' | 'easier'
export type Grade = 'correct' | 'assisted' | 'wrong'

export type Profile = {
  level: number
  placement: { word: string; independent: boolean }[] | null
  recent: boolean[]
}

const bound = (level: number) => Math.max(1, Math.min(maxLevel, level))
export function startPlacement(): Profile {
  return { level: 2, placement: [], recent: [] }
}

// Храним только состояние подбора, без текста ответов или истории чата.
export function parseProfile(raw: string | null): Profile {
  try {
    const p: Profile = JSON.parse(raw || 'null')
    if (!p || !Number.isInteger(p.level) || p.level !== bound(p.level) ||
        !Array.isArray(p.recent) || p.recent.length > 4 || p.recent.some(v => typeof v !== 'boolean')) return startPlacement()
    if (p.placement !== null && (!Array.isArray(p.placement) || p.placement.length >= placementSize ||
        p.placement.some(t => !t || typeof t.word !== 'string' || !/^[a-z]+$/.test(t.word) || typeof t.independent !== 'boolean'))) {
      return startPlacement()
    }
    return p
  } catch { return startPlacement() }
}

// В каждой тройке проверяем текущую ступень, слово полегче и слово посложнее.
// Это оценка удобной сложности слов в нашем курсе, а не языковой сертификат.
export function targetLevel(p: Profile) {
  if (!p.placement) return p.level
  return bound(p.level + [0, -1, 1][p.placement.length % 3])
}

export function adjustLevel(p: Profile, action: Exclude<PracticeAction, WordAction>): Profile {
  if (action === 'start') return startPlacement()
  const delta = action === 'harder' ? 1 : action === 'easier' ? -1 : 0
  return { level: bound(p.level + delta), placement: null, recent: [] }
}

// Ручная отметка во время проверки помогает выбрать следующую ступень,
// но не превращается в правильный/ошибочный ответ в статистике словаря.
export function afterAnswer(p: Profile, word: string, level: number, result: Grade | WordAction): Profile {
  const independent = result === 'correct' || result === 'known'
  if (p.placement) {
    if (p.placement.some(t => t.word === word)) return p
    const trials = [...p.placement, { word, independent }]
    let next = p.level
    if (trials.length % 3 === 0) {
      const count = trials.slice(-3).filter(t => t.independent).length
      if (count === 3) next++
      if (count <= 1) next--
    }
    return { level: bound(next), placement: trials.length === placementSize ? null : trials, recent: [] }
  }

  // Лёгкие повторения не поднимают уровень, промах на более сложном слове не понижает.
  if (result === 'review' || (independent ? level < p.level : level > p.level)) return p
  const recent = [...p.recent, independent].slice(-4)
  if (recent.length === 4 && recent.every(Boolean)) return adjustLevel(p, 'harder')
  if (recent.slice(-3).filter(v => !v).length >= 2) return adjustLevel(p, 'easier')
  return { ...p, recent }
}

export function practiceCommand(input: string, lesson?: Lesson): PracticeAction | undefined {
  const text = normalizeAnswer(input)
  if (!lesson && !text.includes('английского')) return
  if (/^(?:давай )?(?:определи|проверь|определить|проверить) (?:мой )?уровень(?: английского| лексики)?$|^(?:начни |пройти |давай )?тест на уровень(?: английского| лексики)?$/.test(text)) return 'start'
  if (!lesson || (lesson.mode !== 'ask' && lesson.mode !== 'pictures')) return
  // Однословный перевод имеет приоритет над управлением. «Давай проще» остаётся командой.
  if (text === lesson.word || (lesson.word === 'easier' && /^(?:легче|проще)$/.test(text)) ||
      (lesson.word === 'harder' && /^(?:труднее|сложнее)$/.test(text)) ||
      (lesson.word === 'repeat' && text === 'повторить')) return
  if (/^(?:давай )?(?:пропусти|пропустить|закончи) (?:тест|проверку)(?: уровня)?$|^без теста$|^skip (?:the )?test$/.test(text)) return 'skip'
  const request = text.replace(/^(?:давай|сделай|дай|хочу) /, '').replace(/^слов[ао] /, '').replace(/ слова$/, '')
  if (/^(?:посложнее|сложнее|труднее|потруднее|слишком легко|слишком просто|слишком простые|повысь уровень|повысь сложность|harder)$/.test(request)) return 'harder'
  if (/^(?:попроще|проще|полегче|легче|слишком сложно|слишком трудно|понизь уровень|понизь сложность|easier)$/.test(request)) return 'easier'
  if (!lesson.word) return
  if (/^(?:я )?(?:(?:это(?: слово)?|его) )?уже знаю(?: это(?: слово)?| его)?$|^(?:я )?знаю (?:это слово|его)$|^отметь как знакомое$|^i already know (?:this|it)$/.test(text)) return 'known'
  if (/^(?:на повтор|повторить|повторить позже|повтори (?:его )?(?:позже|потом)|повторим (?:потом|позже)|(?:добавь|поставь|оставь) (?:его |это слово )?на повтор(?:ение)?|review later)$/.test(text)) return 'review'
}
