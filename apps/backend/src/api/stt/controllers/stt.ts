import { readFile, stat } from 'node:fs/promises'
import { experimental_transcribe as transcribe, generateText } from 'ai'
import { groq } from '@ai-sdk/groq'
import { issueFishRealtimeTicket } from '../../../utils/fish-realtime'
import {
  logUsage,
  groqWhisperCost,
  groqLlamaCost,
  estimateAudioDurationSec,
} from '../../../utils/log-usage'

// Whisper использует prompt как контекстный hint (стиль, имена собственные).
// Per-language prompts: brand keywords + characteristic слова на нужном языке —
// помогают распознать "Yukai" / "Юкай" / "愉快" правильно. Default RU оставлен для
// backward-совместимости когда language не передан.
const PROMPTS: Record<string, string> = {
  ru: 'Юкай, Yukai, AI-компаньон, робот, аниме, персонаж, голос, эмоция, подписка.',
  en: 'Yukai, AI companion, robot, anime, character, voice, emotion, subscription.',
  ja: '愉快、Yukai、AIコンパニオン、ロボット、アニメ、キャラクター、声、感情。',
  ko: 'Yukai, AI 컴패니언, 로봇, 애니메이션, 캐릭터, 목소리, 감정.',
  zh: '愉快, Yukai, AI伴侣, 机器人, 动漫, 角色, 声音, 情感。',
  de: 'Yukai, KI-Begleiter, Roboter, Anime, Charakter, Stimme, Emotion.',
  fr: 'Yukai, compagnon IA, robot, anime, personnage, voix, émotion.',
  pt: 'Yukai, companheira IA, robô, anime, personagem, voz, emoção.',
  es: 'Yukai, compañera IA, robot, anime, personaje, voz, emoción.',
}
const DEFAULT_PROMPT = PROMPTS.ru
const FISH_MODEL = 'transcribe-2-pro'
const GROQ_MODEL = 'whisper-large-v3-turbo'

async function transcribeWithFish(audio: Uint8Array, mimeType: string, filename: string, language: string) {
  const key = process.env.FISH_AUDIO_API_KEY
  if (!key) throw new Error('FISH_AUDIO_API_KEY is missing')

  const form = new FormData()
  form.set('audio', new Blob([audio], { type: mimeType }), filename)
  form.set('language', language)
  const response = await fetch('https://api.fish.audio/v1/asr', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, model: FISH_MODEL },
    body: form,
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`Fish Audio ASR returned HTTP ${response.status}`)

  const result = await response.json() as { text?: unknown; duration?: unknown }
  if (typeof result.text !== 'string') throw new Error('Fish Audio ASR response is missing text')
  const text = result.text.replace(/<\|speaker:\d+\|>/g, '').trim()
  return { text, duration: typeof result.duration === 'number' ? result.duration : undefined }
}

// Whisper галлюцинирует знакомые фразы при тишине/шуме (обучен на YouTube-субтитрах).
const HALLUCINATION_PATTERNS: RegExp[] = [
  /dimatorzok/i,
  /субтитры\s+(сделал|подготовил|создал|корректор|редактор)/i,
  /корректор\s+субтитров/i,
  /продолжение\s+следует/i,
  /спасибо\s+за\s+(просмотр|внимание)/i,
  /(подписывайтесь|ставьте\s+лайк|колокольчик)/i,
  /^\s*(thanks?\s+for\s+watching|please\s+subscribe|\[music\]|\[applause\])\s*$/i,
  /^[\s.…,!?-]*$/,
]

function isHallucination(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  return HALLUCINATION_PATTERNS.some((re) => re.test(trimmed))
}

// Универсальный prompt — Llama чистит на любом языке. Слова-паразиты
// перечисляем generically ("filler words" на английском, конкретные примеры
// для топ-локалей), но основное правило — сохранить язык input'а.
const CLEAN_SYSTEM_PROMPT = `You clean voice dictation for pasting into a text field.

Rules:
- Keep the original language of the input — do NOT translate
- Remove filler words ("эм", "ну", "типа" / "um", "uh", "like" / "えっと", "あの" / etc.)
- Add proper punctuation and capitalization
- Fix grammar, agreement, conjugation
- Preserve meaning, style, tone
- NO explanations, quotes, prefixes — return ONLY the cleaned text
- If text is already clean, return as-is`

async function cleanText(raw: string): Promise<string> {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const { text } = await generateText({
      model: groq('llama-3.1-8b-instant'),
      system: CLEAN_SYSTEM_PROMPT,
      prompt: trimmed,
      temperature: 0.1,
    })
    return text.trim() || trimmed
  } catch (e) {
    strapi.log.error('[stt] cleanup failed', e)
    return trimmed
  }
}

export default {
  async fishRealtimeTicket(ctx) {
    if (process.env.NODE_ENV !== 'development' || !process.env.FISH_AUDIO_API_KEY) return ctx.notFound()
    ctx.set('Cache-Control', 'no-store')
    return { ticket: issueFishRealtimeTicket() }
  },

  async fishSession(ctx) {
    const agentId = process.env.FISH_VOICE_AGENT_ID
    const apiKey = process.env.FISH_AUDIO_API_KEY
    const enabled = process.env.NODE_ENV === 'development' || process.env.FISH_VOICE_AGENT_ENABLED === 'true'
    if (!enabled || !agentId || !apiKey) {
      return ctx.notFound()
    }
    const userId = ctx.state.user?.id
    if (!userId) return ctx.unauthorized()

    const response = await fetch('https://api.fish.audio/v1/agent/sessions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent_id: agentId,
        end_user_id: String(userId),
        record_audio: false,
      }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      ctx.status = 502
      return { error: `Fish Voice Agent: HTTP ${response.status}` }
    }
    ctx.set('Cache-Control', 'no-store')
    return response.json()
  },

  async transcribe(ctx) {
    const startedAt = Date.now()
    const userId = ctx.state.user?.id
    try {
      // Strapi body parser кладёт файлы из multipart в ctx.request.files
      const files = (ctx.request.files || {}) as Record<
        string,
        { filepath?: string; path?: string; mimetype?: string; originalFilename?: string; size?: number } | undefined
      >
      const audioFile = files.audio
      if (!audioFile) {
        return ctx.badRequest('audio file required')
      }

      const filepath = audioFile.filepath || audioFile.path
      if (!filepath) {
        return ctx.badRequest('audio filepath missing')
      }

      const body = (ctx.request.body || {}) as Record<string, string>
      const language = body.language || 'ru'
      // Per-language prompt — клиент может override через body.prompt, иначе
      // берётся из карты по language. Без этого Whisper bias'ил к русскому.
      const basePrompt = body.prompt || PROMPTS[language] || DEFAULT_PROMPT
      // extraHint — динамический контекст от плагинов (например английские слова
      // из текущей сессии English-plugin). Конкатенируется к базовому prompt,
      // чтобы Whisper знал ожидаемые редкие термины и не транскрибировал их фонетически.
      const extraHint = body.extraHint || ''
      const prompt = extraHint ? `${basePrompt} ${extraHint}`.slice(0, 800) : basePrompt
      const clean = body.clean === 'true'

      const bytes = await readFile(filepath)
      const audioBytes = audioFile.size ?? (await stat(filepath)).size
      const durationSec = estimateAudioDurationSec(audioBytes)

      const audio = new Uint8Array(bytes)
      const useFish = process.env.NODE_ENV === 'development' && process.env.STT_PROVIDER === 'fish'
      const fish = useFish
        ? await transcribeWithFish(audio, audioFile.mimetype || 'application/octet-stream', audioFile.originalFilename || 'audio', language)
        : undefined
      const { text } = fish ?? await transcribe({
        model: groq.transcription(GROQ_MODEL),
        audio,
        providerOptions: { groq: { language, prompt } },
      })

      const hallucinated = isHallucination(text)
      if (hallucinated) {
        strapi.log.info(`[stt] hallucination filtered: ${JSON.stringify(text)}`)
      }
      const finalText = hallucinated
        ? ''
        : clean
          ? await cleanText(text)
          : text

      // Логируем после получения результата, перед return — но fire-and-forget
      // через queueMicrotask чтоб не блокировать ответ юзеру.
      queueMicrotask(() => {
        logUsage({
          userId,
          type: 'stt',
          model: useFish ? FISH_MODEL : GROQ_MODEL,
          tokensIn: 0,
          tokensOut: finalText.length,
          costUsd: (fish ? (fish.duration ?? durationSec) * 0.16 / 3600 : groqWhisperCost(durationSec))
            + (clean ? groqLlamaCost(text.length, finalText.length) : 0),
          durationMs: Date.now() - startedAt,
          meta: { audioBytes, language, clean, hallucinated },
        })
      })

      return { text: finalText }
    } catch (e) {
      strapi.log.error('[stt] failed', e)
      ctx.status = 500
      return { error: e instanceof Error ? e.message : String(e) }
    }
  },
}
