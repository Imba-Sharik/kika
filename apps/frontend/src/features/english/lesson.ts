import type { Grade, Profile } from './adaptive'

export const modes = ['ask', 'pictures', 'dialogue', 'listening', 'grammar', 'auto'] as const
export type Mode = typeof modes[number]
type Preferences = { mode?: Mode; language?: 'Russian' | 'English'; difficulty?: 'starter' | 'harder'; reverse?: boolean }
export type Lesson = Preferences & {
  choose?: boolean
  noHints?: boolean
  word?: string
  profile?: Profile
  // Наводящая реплика Юкай учитывается в прогрессе, но не расходует
  // первую запрошенную подсказку (картинку в ASK).
  hints?: number
  guided?: boolean
  intent?: 'answer' | 'hint' | 'reveal' | 'repeat' | 'prompt' | 'next'
}
export const preferenceKey = 'yukai:english:preferences:v1'

export function preferences(raw: string | null): Preferences {
  try {
    const p = JSON.parse(raw || '{}')
    return {
      reverse: p.reverse === true,
      mode: modes.includes(p.mode) ? p.mode : undefined,
      language: ['Russian', 'English'].includes(p.language) ? p.language : undefined,
      difficulty: ['starter', 'harder'].includes(p.difficulty) ? p.difficulty : undefined,
    }
  } catch { return {} }
}

const selectors: [Mode, RegExp][] = [
  ['ask', /(?:^| )(?:ask|аск|вопросы|без картинок|без подсказок|самостоятельно)$/],
  ['pictures', /картин(?:ками|ки|ках|ок)|по картинке|иллюстраци|pictures|guess the word/],
  ['dialogue', /диалог|поболтаем|разговорн|представь что мы|разыграем|dialogue|role play|free talk/],
  ['listening', /аудирован|на слух|listening/],
  ['grammar', /грамматик|grammar/],
  ['auto', /на тво[её] усмотрение|выбери сама|автоформат|surprise me/],
]

export function normalizeAnswer(input: string) {
  return input.toLowerCase().replace(/ё/g, 'е').replace(/[\p{P}\s]+/gu, ' ').trim().replace(/^юкай /, '')
}

export function transition(current: Lesson | undefined, defaults: Preferences, input: string):
  { lesson?: Lesson; save?: Preferences } | undefined {
  const s = normalizeAnswer(input)
  // Одно слово может совпасть с командой. Явные «стоп урок» и выбор
  // кнопкой остаются командами даже при изучении stop и ask.
  if (current?.word && (current.mode === 'ask' || current.mode === 'pictures') &&
      (current.reverse ? s === current.word : current.word === 'stop' && s === 'стоп')) {
    return { lesson: { ...current, intent: 'answer' }, save: undefined }
  }
  const start = /(?:учим|учить|изучать|практиковать|заниматься|занятие|урок|потренируем|давай|поболтаем|повторим).*английск|^английский$|^попрактикуемся$|(?:learn|practice|study|start|teach me) english|english lesson/.test(s)
  if (!current && !start) return
  if (/^(?:давай )?(?:закончим|заверши|останови|закончи|хватит|выйди из|стоп)(?: урок[а-я]*| занят[а-я]*| английск[а-я]*)?(?: английского)?$|^конец (?:урока|занятия)$|^(?:stop|end|finish) (?:the )?lesson$/u.test(s))
    return { lesson: undefined, save: undefined }

  const lesson: Lesson = { ...(current || defaults), intent: 'answer' }
  const changes: Preferences = {}
  const permanent = /всегда|по умолчанию|запомни|always|by default/.test(s)
  const planning = /буду просить|если (?:что|попрошу)|по (?:моей просьбе|запросу)|когда попрошу/.test(s)
  const hint = !planning && !/без подсказ/.test(s) && /подсказ|подскажи|(?:покажи|дай|можно) (?:мне )?(?:картинк|изображение|пример)|первую букву|не помню|затрудняюсь|^hint$|give me a hint|show me a picture/.test(s)
  const selected = modes.find(m => s === 'english lesson ' + m)
  const switching = start || permanent || lesson.choose ||
    /давай|теперь|перейд|переключ|режим|формат|представь|разыграем|без подсказок|без картинок/.test(s) ||
    /^(?:ask|аск|картинки|с картинками|диалог|грамматика|аудирование|на слух|выбери сама|на твое усмотрение)$/.test(s)
  const mode = selected ?? (!hint && !planning && switching
    ? selectors.find(([, pattern]) => pattern.test(s))?.[0] : undefined)
  if (mode) {
    changes.mode = mode
    lesson.noHints = /без подсказок/.test(s)
  }
  if (/^(?:по русски|на русском|in russian)$|(?:говори|объясняй|скажи|давай|теперь|только).*?(?:по русски|на русском)|(?:explain|speak) in russian/.test(s)) changes.language = 'Russian'
  const speakEnglish = /на английском(?: языке)? (?:говорить|говори|разговаривать)|(?:говори|разговаривай|объясняй|только) на английском|(?:explain|speak) in english/.test(s)
  if (speakEnglish) changes.language = 'English'
  if (/с русского на английский|я (?:буду )?(?:отвеча|переводи)ть на английск|^давай наоборот$/.test(s))
    changes.reverse = s === 'давай наоборот' ? !lesson.reverse : true
  if (/с английского на русский|перевод на русском|переводить на русский|отвечать на русском|^переведи на русский$/.test(s))
    changes.reverse = false
  if (!lesson.mode && !changes.mode && (speakEnglish || planning || changes.reverse !== undefined ||
    (lesson.choose && /^(?:да|давай|давай начнем|начинай|поехали|yes|start)$/.test(s)))) changes.mode = 'ask'
  if (/попроще|полегче|слишком сложно|с нуля|easier/.test(s)) changes.difficulty = 'starter'
  if (/посложнее|сложнее|слишком легко|harder/.test(s)) changes.difficulty = 'harder'
  Object.assign(lesson, changes)
  if (/выбрать формат|поменяем формат|смени формат|другой формат/.test(s)) lesson.mode = undefined
  lesson.choose = !lesson.mode
  if (lesson.choose || start || Object.keys(changes).length || planning) lesson.intent = 'prompt'
  else if (lesson.word && hint) lesson.intent = 'hint'
  else if (lesson.word && /^(?:я )?(?:не знаю|сдаюсь|пропусти|скажи (?:мне )?(?:правильный )?(?:ответ|перевод)|покажи (?:ответ|перевод)|дай ответ|что (?:это )?значит|как переводится|show the answer|skip|i don t know)$/.test(s))
    lesson.intent = 'reveal'
  else if (/^(?:давай|продолжай|продолжи|продолжаем|давай начнем|начнем|повтори|повтори слово|покажи слово|еще раз|repeat|go on|show me the word)$/.test(s))
    lesson.intent = 'repeat'
  else if (/^(?:дальше|следующее слово|следующую|следующее|next|next word)$/.test(s)) lesson.intent = 'next'
  if (lesson.intent === 'hint') lesson.hints = (lesson.hints || 0) + 1
  return { lesson, save: permanent ? { ...defaults, ...changes } : undefined }
}

export function withHelp(lesson: Lesson, grade: Grade): Grade {
  return grade === 'correct' && (lesson.hints || lesson.guided) ? 'assisted' : grade
}

// Оценку привязываем к вопросу, а не к текущему режиму.
export function assess(lesson: Lesson, reply: string, isCard: (word: string) => boolean = () => false) {
  const next: Lesson = { ...lesson, intent: 'answer' }
  let grade: Grade | undefined
  // Если модель пропустила перевод, восстанавливаем цель по карточке курса.
  const image = reply.match(/\[img:\s*([a-z]+)(?:\|direct)?\s*\]/i)?.[1].toLowerCase()
  // Слово word само входит в курс. Переносим метку только при наличии
  // конкретной картинки, иначе можно затереть следующее задание.
  if (image && isCard(image) && image !== 'word') {
    reply = reply.replace(/\[tr:\s*word(?==|\])/gi, '[tr: ' + image)
  }
  if (lesson.word && lesson.word !== 'word') {
    reply = reply.replace(/\[(correct|hard|wrong|hint):\s*word\]/gi, '[$1: ' + lesson.word + ']')
  }
  if (image && !lesson.choose && isCard(image) && !/\[tr:/i.test(reply) &&
      (!lesson.word || (lesson.word !== image && /\[(correct|wrong|hard):/i.test(reply)))) {
    reply += ' [tr: ' + image + ']'
  }
  const tags = reply.replace(/\[(tr|correct|wrong|hard|hint|assisted):\s*([a-z][a-z -]*?)(?:=[^\]]+)?\]/gi,
    (tag, type: string, raw: string) => {
      const kind = type.toLowerCase()
      const word = raw.toLowerCase().trim()
      if (kind === 'tr') {
        if (next.word !== word) Object.assign(next, { word, hints: 0, guided: false })
        return tag
      }
      if (next.word !== word || lesson.word !== word) return ''
      if (kind === 'hint') {
        next.guided = true
        return ''
      }
      if (lesson.intent === 'hint' || lesson.intent === 'prompt') return ''
      if (kind !== 'hard') grade = withHelp(next, kind as Grade)
      next.word = undefined
      next.hints = 0
      next.guided = false
      return grade === 'assisted' ? '[assisted: ' + word + ']' : tag
    })
  const words = Array.from(tags.matchAll(/\[tr:\s*([a-z][a-z -]*?)(?:=[^\]]+)?\]/gi), m => m[1].trim().toLowerCase())
  return { next, tags, words, grade }
}

export function instructions(s: Lesson) {
  return [
    'You are Yukai, the English tutor. You supply the exercises, pictures and hints. The learner answers. Never swap roles or ask the learner to send an image.',
    s.choose ? 'Offer a choice of ASK, pictures, dialogue, listening, grammar, or your choice. Wait for the learner.'
      : 'Mode: ' + s.mode + '. Give one actual exercise now. After feedback, continue immediately without asking to continue.',
    'Explanation language: ' + (s.language || 'UI language') + '. Difficulty: ' + (s.difficulty || 'beginner, adapt to answers'),
    'Current target: ' + (s.word || 'none') + '. Hints requested: ' + (s.hints || 0) + '. Intent: ' + s.intent,
    s.reverse ? 'In ASK and pictures, give the native meaning and ask for the English word.' :
      'In ASK and pictures, say and display the English word first, then ask for its meaning in the learner’s language. If the learner is a native English speaker, ask for a simple explanation in English. Repeating the prompt is not a translation.',
    'ASK gives an image only when requested. In pictures include [img: book] after the English word (replace book with the actual target). Use context for ambiguous terms. No picture for a sentence-only card.',
    'Dialogue: play the requested role. Listening: say one short English sentence then ask about it. Grammar: one fill-in-the-blank. Auto: choose based on errors.',
    'One question at a time. Never include the expected answer in the question. On a hint give one useful clue for the same word. Do not give a grade for questions, repetition, corrections of your behavior or changing preferences.',
    'Use [tr: book=книга] to start a vocabulary target. Replace the example with the actual English word and its translation into the learner’s language. These tags are hidden. Do not output generic placeholders.',
    'Before the next question use [correct: book] for a correct meaning, [wrong: book] if incorrect or giving up, [hint: book] after help. Only grade the previous target. Accept valid synonyms and word forms.',
  ].join('\n')
}
