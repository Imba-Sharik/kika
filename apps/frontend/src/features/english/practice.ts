import type { ChatEntry } from '../plugin-system/types'
import { adjustLevel, afterAnswer, cefrLabel, placementSize, type PracticeAction, type Profile } from './adaptive.ts'
import type { Lesson } from './lesson.ts'
import type { EnglishItem } from './english-md.ts'
import { nextTarget, vocabularyTurn } from './vocabularyTurn.ts'

type Course = typeof import('./course/catalog')

function levelMessage(level: number, english: boolean) {
  return (english ? 'Vocabulary level ' : 'Уровень лексики ') + cefrLabel(level) + '.'
}

// Фразы управления обрабатываются локально, без проверки перевода.
// При ручной смене уровня сразу даём новое слово, не оценивая предыдущее.
export function preparePractice(s: Lesson, profile: Profile, action?: PracticeAction, wordLevel = profile.level) {
  const english = s.language === 'English'
  let notice = ''
  const first = !s.profile
  if (action === 'known' || action === 'review') {
    if (s.word) {
      profile = afterAnswer(profile, s.word, wordLevel, action)
      notice = action === 'known' ? (english ? 'Marked as known.' : 'Отмечаю как знакомое.')
        : (english ? 'We’ll review it later.' : 'Вернёмся к этому слову позже.')
      if ((s.profile?.placement && !profile.placement) || (!profile.placement && s.profile?.level !== profile.level)) {
        notice += ' ' + levelMessage(profile.level, english)
      }
    }
  } else if (action) {
    profile = adjustLevel(profile, action)
    notice = levelMessage(profile.level, english)
  }
  if (profile.placement && (first || action === 'start')) {
    const remaining = placementSize - profile.placement.length
    notice = profile.placement.length
      ? (english ? 'Let’s finish the level check. ' + remaining + ' left.' : 'Продолжим проверку уровня. Осталось заданий — ' + remaining + '.')
      : (english ? 'Let’s find your level in 15 words. Say “skip the test” to skip it.'
        : 'Подберём сложность за 15 слов. Можно сказать «пропусти тест».')
  }
  const reset = action || first ? { word: undefined, hints: 0, guided: false, intent: 'prompt' as const } : {}
  return { session: { ...s, ...reset, profile }, notice }
}

export function practiceTurn(
  session: Lesson & { profile: Profile }, input: string,
  course: Pick<Course, 'curriculum' | 'pictures' | 'levelOf' | 'placementWords' | 'lessonCard'>,
  items: readonly EnglishItem[], shown: ReadonlySet<string>, delay: ReadonlyMap<string, number>,
  messages: readonly ChatEntry[], notice = '', action?: PracticeAction,
) {
  const { word, profile } = session
  const sequence = session.mode === 'pictures' ? course.pictures : course.curriculum
  const english = session.language === 'English'
  return vocabularyTurn(session, input, course.lessonCard(word ?? ''), grade => {
    // До подтверждения ответа чатом это только прогноз. Отменённая голосом
    // генерация не меняет уровень и не добавляет попытку в результаты теста.
    const next = grade && word ? afterAnswer(profile, word, course.levelOf(word), grade) : profile
    const completed = profile.placement && !next.placement
    const changed = !profile.placement && next.level !== profile.level
    const forceLevel = !!completed || changed || action === 'harder' || action === 'easier'
    const target = nextTarget(items, sequence, shown, word, Date.now(), {
      profile: next, levelOf: course.levelOf, placementWords: course.placementWords, delay, forceLevel,
    })
    const message = completed ? (english ? 'Level check complete. ' : 'Проверка закончена. ') + levelMessage(next.level, english)
      : changed ? levelMessage(next.level, english) : notice
    return { card: course.lessonCard(target ?? ''), notice: message }
  }, messages)
}
