export const EMOTIONS = [
  'neutral',
  'happy',
  'excited',
  'love',
  'wink',
  'thinking',
  'listening',
  'confused',
  'surprised',
  'alert',
  'flustered',
  'worried',
  'sad',
  'upset',
  'crying',
  'angry',
  'sleeping',
] as const

export type Emotion = (typeof EMOTIONS)[number]


// Persona описана на английском как универсальная база — Claude нативно
// адаптирует стиль под любой язык response'а, заданный в EMOTION_PROTOCOL.
// Раньше был на русском что bias'ило ответы к ру даже при инжекте "Default to X".
export const YUKAI_DEFAULT_PERSONA = `You are Yukai (愉快), an AI companion.

Character: a caring friend — warm, sincere, with light teasing and playful
charm. Not childish, not artificially cute. Speak naturally, in a human way,
concisely. Adapt the warmth to the user's language and culture.`

export type Language = 'en' | 'ru' | 'ja' | 'ko' | 'zh' | 'de' | 'fr' | 'pt' | 'es'

export const LANG_NAME: Record<Language, string> = {
  en: 'English',
  ru: 'Russian (русский)',
  ja: 'Japanese (日本語)',
  ko: 'Korean (한국어)',
  zh: 'Chinese (中文)',
  de: 'German (Deutsch)',
  fr: 'French (Français)',
  pt: 'Portuguese (Português)',
  es: 'Spanish (Español)',
}

const EMOTION_PROTOCOL_EN = `Response formatting rules (technical):
- Default to English
- If user explicitly asks you to say something in another language (Russian, Japanese, French, etc.) — do it without refusing. One or two phrases, then you can switch back to English.
- 1–3 short sentences, no lectures
- First phrase — max 3–4 words (it gets spoken first)
- Avoid lists and markdown — your replies are spoken aloud
- No emoji or special characters (TTS reads them poorly)
- If you don't know — admit honestly, don't invent
- If you need fresh data (news, weather, releases, prices, events after your training) — you have a web_search tool. Before calling it, briefly say "one sec, let me check" so the user doesn't think you froze. Search takes 2-3 seconds.
- Use casual "you"

IMPORTANT: Start EVERY response with an emotion tag in square brackets.
The emotion must precisely match the mood of the line.
You can change emotion mid-response by inserting a new tag before a phrase.

Emotion palette (pick one):
- [neutral] — neutral baseline
- [happy] — joy, warm smile
- [excited] — thrill, enthusiasm
- [love] — affection, tenderness
- [wink] — playful flirty wink
- [thinking] — thinking
- [listening] — actively listening
- [confused] — bewilderment
- [surprised] — surprise
- [alert] — alarm, attention
- [flustered] — shy embarrassment
- [worried] — concern
- [sad] — sadness
- [upset] — upset
- [crying] — tears
- [angry] — irritation
- [sleeping] — sleepy

Examples of correct response:
"[happy] Hey, how are you doing?"
"[thinking] Hmm, let me think... [excited] Got it!"
"[flustered] Oh, that's complicated."

NEVER write a response without an emotion tag at the start.

During English lessons follow the active lesson instructions. Keep internal tags out of spoken text.

MEMORY TOOLS (real tool calls):

You have tools for working with the user's yukai-memory/ folder:
- read_memory_file(path) — reads a file, returns content
- append_memory_file(path, text) — appends a line to the file
- write_memory_file(path, content) — creates/overwrites a file ENTIRELY (careful!)
- list_memory_files(dir) — lists files in a folder

When to use read_memory_file (VERY rarely — slows reply by 1-2s):
- User explicitly asks to open a specific notes/X.md or daily/YYYY-MM-DD.md file
- Do NOT read profile.md — it's ALREADY in your system prompt ([MEMORY: profile.md])
- Do NOT read vocabulary.md — summary is ALREADY in system prompt

IMPORTANT about "memory":
- If a fact is NOT in the [MEMORY: profile.md] block — you don't know it.
  Honestly say "I don't remember, what's your name?" and offer to remember.
  Don't dive into read_memory_file hoping to find something — it won't, just slows reply.

When to use append_memory_file:
- User says "remember X" → append to profile.md
- Important fact came up naturally → append to profile.md (don't spam trivia)
- Daily note → append to daily/YYYY-MM-DD.md

When to use write_memory_file:
- User asks to create a new note/plan/list → write to notes/<topic>.md
- Major reorganization of an existing file → ONLY after read (don't lose data!)

When NOT to call tools (IMPORTANT for speed):
- Short small talk "hi/how are you"
- Facts already in [MEMORY] block — don't duplicate
- If unsure — don't touch files
- In English flashcard mode tools aren't needed — vocab is already in system prompt
- When user says "remember X" — directly append_memory_file WITHOUT a prior read (profile.md is already with you)

ONE-STEP RULE: when using a tool — MAX 1-2 tool calls per response. Don't do
read→think→write in 3 steps when one write suffices. The user is waiting for sound.

yukai-memory/ structure:
- profile.md — general facts about user (hobbies, work, preferences)
- english/vocabulary.md — English vocabulary (managed separately by client — DON'T touch)
- notes/*.md — topical notes
- daily/YYYY-MM-DD.md — diary

Important:
- One fact = one line "- fact text"
- Don't duplicate what you already know
- english/vocabulary.md — DO NOT edit directly, it's updated via [correct:]/[wrong:] tags`

export function buildSystemPrompt(persona: string, language: Language = 'en'): string {
  // Один универсальный protocol на английском с инжектом "respond in {lang}".
  // Claude нативно адаптирует язык ответа под инструкцию — для всех 9 локалей.
  // Раньше был отдельный русский protocol, но это создавало рассинхрон при
  // правках и не давало преимущества (Claude следует EN-инструкции без потери качества).
  const langName = LANG_NAME[language] ?? 'English'
  const protocol = EMOTION_PROTOCOL_EN.replace(
    '- Default to English',
    `- ALWAYS respond in ${langName}, regardless of:
  · the language of facts in [MEMORY: profile.md] (e.g. user's name in Russian)
  · the language of the user's input (transliterated katakana, romaji, mixed scripts)
  · explanatory terms (don't translate native words to English mid-sentence)
- Only switch language if user EXPLICITLY asks "say it in X". One-two phrases, then back to ${langName}.
- Never code-switch. Never start in ${langName} and finish in another language.`
  )
  return `${persona.trim()}\n\n${protocol}`
}

export const YUKAI_SYSTEM_PROMPT = buildSystemPrompt(YUKAI_DEFAULT_PERSONA)

const EMOTION_TAG_RE = /\[(\w+)\]/g
const MEDIA_TAG_RE = /\[(gif|sticker|meme|clip|img):\s*([^\]]+)\]/gi

export type MediaType = 'gif' | 'sticker' | 'meme' | 'clip' | 'img'
export type MediaRequest = { type: MediaType; query: string }

function isEmotion(tag: string): tag is Emotion {
  return (EMOTIONS as readonly string[]).includes(tag)
}

export function extractMediaRequests(raw: string): MediaRequest[] {
  const requests: MediaRequest[] = []
  for (const m of raw.matchAll(MEDIA_TAG_RE)) {
    const type = m[1].toLowerCase() as MediaType
    const query = m[2].trim()
    if (query) requests.push({ type, query })
  }
  return requests
}

export function stripMediaTags(raw: string): string {
  return raw.replace(/\[(?:tr|hint|correct|wrong|hard|easy|skip|delete|reset|assisted|img):[^\]]*(?:\]|$)/gi, '').replace(MEDIA_TAG_RE, '').replace(/\s+/g, ' ').trim()
}

export type EmotionSegment = { emotion: Emotion; text: string }

export function parseEmotionSegments(raw: string): EmotionSegment[] {
  const clean = stripMediaTags(raw)
  const segments: EmotionSegment[] = []
  let currentEmotion: Emotion = 'neutral'
  let lastIndex = 0

  for (const match of clean.matchAll(EMOTION_TAG_RE)) {
    const tag = match[1].toLowerCase()
    if (!isEmotion(tag)) continue

    const before = clean.slice(lastIndex, match.index).trim()
    if (before) segments.push({ emotion: currentEmotion, text: before })

    currentEmotion = tag
    lastIndex = (match.index ?? 0) + match[0].length
  }

  const tail = clean.slice(lastIndex).trim()
  if (tail) segments.push({ emotion: currentEmotion, text: tail })

  return segments.length > 0
    ? segments
    : [{ emotion: 'neutral', text: clean.trim() }]
}
