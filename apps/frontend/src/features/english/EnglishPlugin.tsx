'use client'

import { createContext, useContext, useLayoutEffect, useSyncExternalStore, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { adaptiveKey, afterAnswer, parseProfile, practiceCommand, type PracticeAction, type WordAction } from './adaptive'
import { practiceTurn, preparePractice } from './practice'
import type { YukaiPlugin, YukaiContext, ChatTurn } from '@/features/plugin-system/types'
import { useEnglishVocabulary } from './useEnglishVocabulary'
import { EnglishPanel } from './EnglishPanel'
import { statusOf, INTERVALS_DAYS, type EnglishItem, type CurriculumEntry, type ProgressEntry } from './english-md'
import { loadCourse, readyCourse } from './course/load'
import first100 from './first100.json'
import { assess, instructions, preferenceKey, preferences, transition, type Lesson } from './lesson'

// Встроенный курс не подменяет язык ученика русскими переводами из галереи.
const firstWords: CurriculumEntry[] = first100.map(({ word }) => ({ word }))

// Вызовы из микрофона происходят вне React. Панель подписывается только
// на изменения занятия, а сообщения берёт из общей истории useChat.
let lesson: Lesson | undefined
let thread = ''
const shown = new Set<string>()
const reviewDelay = new Map<string, number>()
let vocabulary: ReturnType<typeof useEnglishVocabulary> | undefined
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
function snapshot() { return lesson }
function publish(next?: Lesson) {
  lesson = next
  for (const listener of listeners) listener()
}

function readProfile() {
  let raw = null
  try { raw = localStorage.getItem(adaptiveKey) } catch {}
  return parseProfile(raw)
}

function setWordStatus(word: string, action: WordAction) {
  vocabulary?.setWordStatus(word, action)
  if (action === 'review' && lesson && shown.has(word)) reviewDelay.set(word, 3)
  else reviewDelay.delete(word)
}

function isPractice(s?: Lesson) {
  return s?.mode === 'ask' || s?.mode === 'pictures'
}

function handleLesson(input: string, ctx: YukaiContext, label = input, button?: PracticeAction) {
  // Команды с именем сервиса сохраняют приоритет даже во время урока.
  if (lesson && /(?:spotify|спотифай|включи музыку|выключи музыку)/i.test(input)) return false
  if (lesson && /^(?:кхе|кхм|эм+|мм+|эхм)[.!?…]*$/i.test(input.trim())) return true
  const builtIn = ctx.language === 'ru' && !vocabulary?.getSnapshot().curriculum.length
  const action = builtIn ? button ?? practiceCommand(input, lesson) : undefined
  let saved = null
  try { saved = localStorage.getItem(preferenceKey) } catch {}
  const change = action && isPractice(lesson)
    ? { lesson: { ...lesson } }
    : transition(lesson, preferences(saved), action === 'start' ? 'English lesson: ask' : input)
  if (!change) return false
  if (!lesson && change.lesson) {
    thread = 'english-' + crypto.randomUUID()
    shown.clear()
    reviewDelay.clear()
    ctx.ui.openPanel('english')
  }
  if (change.save) {
    try { localStorage.setItem(preferenceKey, JSON.stringify(change.save)) } catch {}
  }
  if (!change.lesson) {
    publish()
    vocabulary?.flushSession()
    const exercise = ctx.language === 'ru' ? 'Урок закончен.' : ctx.language === 'en' ? 'Lesson complete.' : undefined
    void ctx.chat.send(label, undefined, { thread, exercise })
    return true
  }

  const practice = builtIn && isPractice(change.lesson)
    ? preparePractice(change.lesson, lesson?.profile ?? readProfile(), action, lesson?.word ? readyCourse()?.levelOf(lesson.word) : undefined)
    : undefined
  if (practice && lesson?.word && (action === 'known' || action === 'review')) {
    setWordStatus(lesson.word, action)
  }
  const current: Lesson = practice?.session ?? { ...change.lesson, profile: undefined }
  publish(current)
  const respond = () => {
    if (lesson !== current) return
    const course = readyCourse()
    let exercise: ChatTurn['exercise']
    if (ctx.language === 'ru' && current.choose) {
      exercise = 'Стартуем с ASK? Я назову слово по-английски, а ты переведёшь его на русский. Можешь выбрать другой режим.'
    } else if (practice && course) {
      exercise = practiceTurn(
        practice.session, input, course, vocabulary?.getSnapshot().items ?? [], shown, reviewDelay,
        ctx.chat.thread(thread).messages, practice.notice, action,
      )
    }
    void ctx.chat.send(label, undefined, { thread, exercise })
  }
  if (!current.choose && !readyCourse()) void loadCourse().then(respond)
  else respond()
  return true
}

type EnglishPluginState = { items: EnglishItem[]; progress: ProgressEntry[]; builtIn: boolean }

const EngCtx = createContext<EnglishPluginState | null>(null)
function useEngPlugin(): EnglishPluginState {
  const v = useContext(EngCtx)
  if (!v) throw new Error('EnglishPlugin not mounted')
  return v
}

function EnglishProvider({ ctx, children }: { ctx: YukaiContext; children: ReactNode }) {
  const english = useEnglishVocabulary()

  useLayoutEffect(() => {
    vocabulary = english
  }, [english])

  useLayoutEffect(() => () => {
    vocabulary = undefined
    lesson = undefined
    thread = ''
    shown.clear()
    reviewDelay.clear()
  }, [])

  return <EngCtx.Provider value={{ items: english.items, progress: english.progress, builtIn: !english.curriculum.length && ctx.language === 'ru' }}>{children}</EngCtx.Provider>
}

function EnglishPanelSlot({ ctx }: { ctx: YukaiContext }) {
  const eng = useEngPlugin()
  const state = useSyncExternalStore(subscribe, snapshot, snapshot)
  const t = useTranslations('english')
  const runAction = (action: PracticeAction) => {
    const label = t('adaptive.' + action)
    handleLesson(label, ctx, label, action)
  }
  return (
    <EnglishPanel
      key={thread}
      {...ctx.chat.thread(thread)}
      active={!!state}
      mode={state?.mode}
      adaptive={eng.builtIn ? {
        level: state?.profile?.level ?? 2,
        placement: state?.profile?.placement?.length ?? null,
        hasWord: !!state?.word,
        onAction: runAction,
      } : undefined}
      onWordStatus={(word, action) => {
        if (state?.profile && state.word === word) runAction(action)
        else setWordStatus(word, action)
      }}
      onLesson={mode => handleLesson('English lesson: ' + mode, ctx, t('modes.' + mode))}
      onHint={state?.word ? () => handleLesson('Подскажи', ctx, t('hint')) : undefined}
      onFinish={() => handleLesson('Закончим урок', ctx, t('finish'))}
      items={eng.items}
      progress={eng.progress}
      onClose={ctx.ui.closePanel}
    />
  )
}

export const englishPlugin: YukaiPlugin = {
  id: 'english',
  name: 'Изучение английского',
  icon: '🔤',
  description: 'Карточки + SRS-трекер с интервалами 1d→60d. Курс через english/curriculum.md.',
  permissions: ['chat', 'memory', 'speaker'],
  Provider: EnglishProvider,
  slots: {
    radial: {
      angle: 45,
      title: 'История английского',
      onClick: (ctx) => ctx.ui.openPanel('english'),
    },
    panel: EnglishPanelSlot,
  },
  handleCommand: handleLesson,
  injectSystemContext(id) {
    if (!lesson || id !== thread) return null

    const { items: currentItems, curriculum: currentCurriculum } = vocabulary?.getSnapshot() ?? { items: [], curriculum: [] }
    const now = Date.now()
    const due = currentItems
      .filter((it) => statusOf(it) === 'learning' && it.nextReview <= now)
      .sort((a, b) => a.nextReview - b.nextReview)
    const upcoming = currentItems.filter((it) => statusOf(it) === 'learning' && it.nextReview > now)
    const newWords = currentItems.filter((it) => statusOf(it) === 'new')
    const known = currentItems.filter((it) => statusOf(it) === 'known')

    // Топ-5 проблемных слов (по количеству ошибок)
    const problem = [...currentItems]
      .filter((it) => it.wrong >= 2)
      .sort((a, b) => b.wrong - a.wrong)
      .slice(0, 5)

    // Следующие из curriculum (которых нет в items) — приоритет источника новых слов
    const knownWordsSet = new Set(currentItems.map((it) => it.word))
    const builtIn = readyCourse()
    const defaults = lesson.mode === 'pictures' ? builtIn?.pictures : builtIn?.curriculum
    const course: CurriculumEntry[] = currentCurriculum.length ? currentCurriculum : (defaults ?? firstWords)
    const curriculumNext = course
      .filter((c) => !knownWordsSet.has(c.word))
      .slice(0, 10)

    const daysDiff = (ts: number) => Math.round((ts - now) / 86_400_000)
    const fmtWord = (it: EnglishItem) => it.translation ? `${it.word}=${it.translation}` : it.word

    const lines: string[] = ['[English learning session]']

    if (due.length > 0) {
      lines.push(`\nDue for review today (${due.length}):`)
      for (const it of due.slice(0, 15)) {
        const daysLate = Math.abs(daysDiff(it.nextReview))
        const interval = it.intervalIdx < INTERVALS_DAYS.length ? `${INTERVALS_DAYS[it.intervalIdx]}d` : '60d'
        const tr = it.translation ? `=${it.translation}` : ''
        lines.push(`- ${it.word}${tr} (${interval}${daysLate > 0 ? `, ${daysLate}d overdue` : ''})`)
      }
    }

    if (problem.length > 0) {
      lines.push(`\nProblem words (high error rate, give extra attention):`)
      for (const it of problem) {
        const tr = it.translation ? `=${it.translation}` : ''
        lines.push(`- ${it.word}${tr} (${it.wrong}✗ vs ${it.correct}✓${it.hard ? ' HARD' : ''})`)
      }
    }

    if (curriculumNext.length > 0) {
      lines.push(`\nNext from curriculum (introduce these as new words, in order):`)
      for (const c of curriculumNext) {
        lines.push(`- ${c.word}${c.translation ? `=${c.translation}` : ''}`)
      }
    } else if (newWords.length > 0) {
      lines.push(`\nNew words available (${newWords.length}): ${newWords.slice(0, 10).map(fmtWord).join(', ')}`)
    }

    if (upcoming.length > 0 && upcoming.length <= 20) {
      lines.push(`\nNot yet due (skip): ${upcoming.map((it) => `${it.word}(in ${daysDiff(it.nextReview)}d)`).join(', ')}`)
    }

    // Передаём только подсказки к текущему блоку, без описаний иллюстраций и всего каталога.
    const targets = new Set([
      ...curriculumNext.map(c => c.word),
      ...due.slice(0, 15).map(c => c.word),
      ...(lesson.word ? [lesson.word] : []),
    ])
    if (builtIn) lines.push(...builtIn.cardInstructions(targets))
    lines.push('For open and forget ask for the verb, with a short sentence gap. For cold ask how she feels. For because and however use a sentence gap only, no images.')
    if (known.length > 0) {
      lines.push(`\nKnown — do NOT practice unless user requests блиц-тест: ${known.slice(0, 25).map((it) => it.word).join(', ')}`)
    }

    lines.push(`
Use the following format, even on a user's first lesson.
${instructions(lesson)}
Review due words first, then up to 7 new words. Up to 15 reviews. Respect the user's choice of topic.
Manual control tags (use ONLY when user explicitly says):
- [reset: word] — "забыл совсем" → restart from 1d
- [easy: word] — "слишком легко" → jump to 30d
- [skip: word] — "уже знаю" → mark as known
- [delete: word] — "убери это слово" → remove from list

Tone: friendly, brief, voice-first conversation. No lectures. Praise progress, never scold mistakes.`)

    return lines.join('\n')
  },
  onChatResponse(fullText, id) {
    if (!lesson || id !== thread) return
    const course = readyCourse()
    const { next, tags, words, grade } = assess(lesson, fullText, word =>
      course?.lessonCard(word)?.picture ?? firstWords.some(card => card.word === word))
    if (course && lesson.profile) {
      if (grade && lesson.word) {
        next.profile = afterAnswer(lesson.profile, lesson.word, course.levelOf(lesson.word), grade)
      }
      if (next.word && words.length && !shown.has(next.word)) {
        for (const [word, left] of reviewDelay) {
          if (left <= 1) reviewDelay.delete(word)
          else reviewDelay.set(word, left - 1)
        }
      }
      try { localStorage.setItem(adaptiveKey, JSON.stringify(next.profile)) } catch {}
    }
    for (const word of words) shown.add(word)
    if (words.length) vocabulary?.addWords(words)
    vocabulary?.applyTags(tags)
    publish(next)
  },
}
