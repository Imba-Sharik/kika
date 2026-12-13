'use client'

import { useRef, useState } from 'react'
import { historyFor } from './thread'
import {
  buildSystemPrompt,
  LANG_NAME,
  type Emotion,
  type Language,
} from '@/shared/yukai/persona'
import { fetchTts, playViaBlob, playViaStream, type TtsVoice } from '@/features/tts/audio'
import { extractSentences } from '@/features/tts/sentenceStream'
import { executeMemoryTool } from '@/features/memory/executeMemoryTool'
import type { YukaiPlugin, ChatAttachment, ChatEntry, ChatTurn } from '@/features/plugin-system/types'
import { aiFetch } from '@/shared/api/aiFetch'

// Триггер-слова, при которых разрешаем tool_use. В обычном разговоре tools выключены —
// лишние tool_calls создают паузы 1-2с между фразами.
export const TOOLS_TRIGGER_RE = /(?:запомни|вспомни|запиши|добавь|сохрани|создай заметк|открой файл|открой заметк|удали|запоминай|remember|save (?:this|a note)|open (?:the )?(?:file|note))/i

import { isMusicRequest } from '@/features/spotify/voiceCommand'

type UseChatOptions = {
  persona: string                    // характер Yukai (для system prompt)
  language: Language                 // язык по умолчанию (ru / en) — меняет EMOTION_PROTOCOL
  voice: TtsVoice                    // голос для TTS (дефолт)
  // Опционально: динамический выбор голоса/скорости на каждое предложение.
  // Используется English-plugin: если Yukai говорит на английском в русской сессии,
  // нужен английский голос (Pretty girl), а не русская Mita.
  resolveTts?: (sentence: string) => { voice: TtsVoice; speed?: number }
  profileMd: string                  // инжектится в [ПАМЯТЬ: profile.md]
  plugins: YukaiPlugin[]              // активные плагины — для injectSystemContext / onChatResponse
  audioElRef: React.RefObject<HTMLAudioElement | null>
  audioEl: HTMLAudioElement | null
  onEmotion: (e: Emotion) => void    // обновление лица персонажа
  onProfileUpdate: (md: string) => void  // инвалидация кеша после write/append в profile.md
}

// Главный чат-пайплайн: Claude streaming + TTS очередь + tool execution.
// Вызывающий рендерит streaming/loading/speaking — хук держит их в своём state.
export function useChat(opts: UseChatOptions) {
  const [messages, renderMessages] = useState<ChatEntry[]>([])
  const history = useRef<ChatEntry[]>([])
  const [activeThread, setActiveThread] = useState<string>()
  function setMessages(update: (previous: ChatEntry[]) => ChatEntry[]) {
    history.current = update(history.current)
    renderMessages(history.current)
  }
  function localMessage(role: 'user' | 'assistant', content: string) {
    setMessages(prev => [...prev, { role, content, localOnly: true }])
  }
  const [streaming, setStreaming] = useState<string>('')
  const [loading, setLoading] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Refs для barge-in: interrupt() из любого места обрывает текущий send().
  // abortRef — стопит fetch к /api/chat и /api/tts.
  // currentQueueRef — чтобы обнулить очередь TTS снаружи send()-скоупа.
  // interruptedRef — флаг: "юзер прервал", чтобы send() не ломался исключением.
  const abortRef = useRef<AbortController | null>(null)
  const currentQueueRef = useRef<Array<{ resPromise: Promise<Response | null>; emotion: Emotion }> | null>(null)
  const interruptedRef = useRef(false)

  function interrupt() {
    setStreaming('')
    interruptedRef.current = true
    abortRef.current?.abort()
    if (currentQueueRef.current) currentQueueRef.current.length = 0
    const audio = opts.audioElRef.current ?? opts.audioEl
    if (audio) {
      try {
        audio.pause()
        // Полностью сбрасываем audio — MediaSource иначе может доиграть буфер.
        // 'pause'-listener в playViaStream поймает событие и даст runPlayback выйти.
        audio.removeAttribute('src')
        audio.load()
      } catch {}
    }
    console.log('[chat] interrupt()')
  }

  async function send(userText: string, attachments?: ChatAttachment[], turn?: ChatTurn) {
    const userMsg = userText.trim()
    if (!userMsg && (!attachments || attachments.length === 0)) return
    // Если уже идёт активный send — прерываем его ПОЛНОСТЬЮ (abort fetch +
    // очистка TTS-очереди + остановка audio). Раньше был только abortRef.abort()
    // — fetch отменялся, но уже декодированный TTS audio продолжал играть и
    // очередь не очищалась → накопление параллельных pipeline'ов при быстрой
    // последовательности transcripts.
    interrupt()
    const abortController = new AbortController()
    abortRef.current = abortController
    interruptedRef.current = false
    const thread = turn?.thread
    const exercise = turn?.exercise
    setActiveThread(thread)
    setLoading(true)
    opts.onEmotion('thinking')
    setError(null)
    setStreaming('')

    // Если есть картинки — собираем multimodal content (text + image parts).
    // Claude видит картинку как нативный ImagePart и помнит её на следующих ходах,
    // пока не вылезет из context window.
    const userContent = attachments && attachments.length > 0
      ? [
          { type: 'text' as const, text: userMsg },
          ...attachments.map((a) => ({
            type: 'image' as const,
            image: a.image.replace(/^data:image\/\w+;base64,/, ''),
            mediaType: a.mediaType,
          })),
        ]
      : userMsg
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const next: ChatEntry[] = [...history.current, { role: 'user', content: userContent as any, thread }]
    setMessages(() => next)

    const needsTools = !thread && TOOLS_TRIGGER_RE.test(userMsg)
    const playMusic = !thread && process.env.NODE_ENV === 'development' &&
      isMusicRequest(userMsg, messages)
      ? opts.plugins.find(plugin => plugin.playMusic)?.playMusic : undefined
    let musicAttempted = false

    // Очередь воспроизведения TTS — наполняется по мере прихода предложений
    const audioQueue: Array<{ resPromise: Promise<Response | null>; emotion: Emotion }> = []
    currentQueueRef.current = audioQueue
    let streamDone = false
    let playbackPromise: Promise<void> | null = null

    function enqueueSentence(text: string, em: Emotion) {
      if (!text.trim() || (!thread && text.length < 3)) return
      const resolved = opts.resolveTts?.(text)
      const v = resolved?.voice ?? opts.voice
      const spd = resolved?.speed
      audioQueue.push({
        resPromise: fetchTts(text, v, spd, abortController.signal).catch((e) => {
          if (!abortController.signal.aborted) console.error('[chat] TTS fetch:', e)
          return null
        }),
        emotion: em,
      })
      if (!playbackPromise) playbackPromise = runPlayback()
    }

    async function runPlayback() {
      setSpeaking(true)
      let firstSound = true
      try {
        while (!streamDone || audioQueue.length > 0) {
          if (interruptedRef.current || abortController.signal.aborted) break
          if (audioQueue.length === 0) {
            await new Promise<void>((r) => setTimeout(r, 30))
            continue
          }
          const { resPromise, emotion: seg } = audioQueue.shift()!
          opts.onEmotion(seg)
          const res = await resPromise
          if (!res || interruptedRef.current || abortController.signal.aborted) continue
          const audio = opts.audioElRef.current ?? opts.audioEl
          if (!audio) continue
          if (firstSound) {
            // Первая фраза — MSE streaming (мгновенный первый звук).
            await playViaStream(res, audio)
            firstSound = false
          } else {
            // Остальные — через blob URL (нет gap на пересборку MediaSource).
            await playViaBlob(res, audio)
          }
        }
      } finally {
        if (abortRef.current === abortController) setSpeaking(false)
      }
    }

    let full = ''
    let streamBuf = ''
    let streamEmotion: Emotion = 'neutral'

    try {
      // Собираем system prompt: персона + profile + инъекции плагинов
      // (каждый плагин может добавить свою "память" типа английского словаря)
      let systemPrompt = thread ? opts.persona : buildSystemPrompt(opts.persona, opts.language)
      // Memory + plugin инъекции могут содержать факты на любом языке (русское
      // имя в profile.md, английский словарь в English-плагине). Sandwich-prompt:
      // напоминаем Claude перед инжектом и после — отвечать ТОЛЬКО на UI-locale,
      // независимо от языка фактов. Это фиксит code-switching на mixed-context.
      const langName = LANG_NAME[opts.language] ?? opts.language
      const memoryGuard = `\n\n---\nIMPORTANT: The following memory blocks may contain facts in any language (Russian names, English vocabulary, etc.). Use facts as data, but YOUR REPLY MUST BE IN ${langName} ONLY. Do not echo or quote in the source language. Translate names if needed.`
      if (!thread && opts.profileMd && opts.profileMd.trim()) {
        systemPrompt += memoryGuard
        systemPrompt += '\n\n[MEMORY: profile.md]\n' + opts.profileMd
      }
      let lessonActive = false
      for (const plugin of opts.plugins) {
        const injection = plugin.injectSystemContext?.(thread)
        if (injection && injection.trim()) {
          if (plugin.id === 'english') lessonActive = true
          if (!thread && !opts.profileMd?.trim()) systemPrompt += memoryGuard
          systemPrompt += '\n\n' + injection
        }
      }
      // Финальный reminder в самом конце system prompt — последнее что Claude
      // прочитает перед user message. Помогает на длинных prompt'ах.
      if (lessonActive) systemPrompt += `\nLearner interface language: ${langName}. Follow the teacher instructions above.`
      else systemPrompt += `\n\n---\nFINAL REMINDER: Reply in ${langName}. Never code-switch.`

      // Multi-step loop: пока Claude зовёт tools — выполняем локально, продолжаем.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const conversationMessages: any[] = historyFor(next, thread)
      let stepCount = 0
      const MAX_STEPS = 5

      if (exercise) {
        if (typeof exercise === 'string') full = exercise
        else {
          // Одна проверка и короткая реплика преподавателя без общего чата и инструментов.
          const res = await aiFetch('/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              englishFeedback: true,
              system: exercise.check,
              messages: [{ role: 'user', content: userMsg }],
              tools: false,
            }),
            signal: abortController.signal,
          })
          // Сбой проверки оставляет текущую карточку без оценки. Платёжные и
          // прочие ошибки обрабатываются как в обычном чате.
          if (!res.ok && res.status !== 502 && res.status !== 504) throw new Error(await res.text())
          full = exercise.resolve(res.ok ? await res.text() : '')
        }
        if (abortController.signal.aborted) return
        // Отдельные предложения дают английскому слову его собственный голос.
        ;({ remainder: streamBuf, emotion: streamEmotion } = extractSentences(
          full.replace(/___/g, '…'), streamEmotion, enqueueSentence,
        ))
      }
      while (!exercise && stepCount++ < MAX_STEPS) {
        const offerMusic = !!playMusic && stepCount === 1
        const res = await aiFetch('/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            messages: conversationMessages,
            system: systemPrompt,
            tools: needsTools,
            playMusic: offerMusic || undefined,
          }),
          signal: abortController.signal,
        })
        if (!res.ok || !res.body) throw new Error(await res.text())

        // С tools — SSE (UIMessageStream), без tools — plain text stream
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let lineBuf = ''
        let stepText = ''
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const stepToolCalls: any[] = []

        const onText = (delta: string) => {
          stepText += delta
          full += delta
          streamBuf += delta
          setStreaming(full)
          ;({ remainder: streamBuf, emotion: streamEmotion } = extractSentences(
            streamBuf,
            streamEmotion,
            enqueueSentence,
          ))
        }

        while (true) {
          if (interruptedRef.current) { try { reader.cancel() } catch {}; break }
          const { done, value } = await reader.read()
          if (done) break
          const chunk = decoder.decode(value, { stream: true })

          if (!needsTools && !offerMusic) {
            onText(chunk)
            continue
          }

          lineBuf += chunk
          const lines = lineBuf.split('\n')
          lineBuf = lines.pop() ?? ''
          for (const rawLine of lines) {
            const line = rawLine.trim()
            if (!line || !line.startsWith('data:')) continue
            const payload = line.slice(5).trim()
            if (!payload || payload === '[DONE]') continue
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            let evt: any
            try { evt = JSON.parse(payload) } catch { continue }
            if (evt.type === 'text-delta' && typeof evt.delta === 'string') {
              onText(evt.delta)
            } else if (evt.type === 'tool-input-available' && !evt.providerExecuted) {
              stepToolCalls.push({
                toolCallId: evt.toolCallId,
                toolName: evt.toolName,
                args: evt.input,
              })
            }
          }
        }

        if (stepToolCalls.length === 0) break
        if (abortController.signal.aborted) return

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const assistantContent: any[] = []
        if (stepText) assistantContent.push({ type: 'text', text: stepText })
        for (const tc of stepToolCalls) {
          assistantContent.push({
            type: 'tool-call',
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            input: tc.args,
          })
        }
        conversationMessages.push({ role: 'assistant', content: assistantContent })

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const toolResults: any[] = []
        for (const tc of stepToolCalls) {
          if (abortController.signal.aborted) return
          let output
          if (tc.toolName === 'play_music') {
            const query = tc.args?.query
            let value = 'Playback unavailable'
            if (offerMusic && playMusic && !musicAttempted && typeof query === 'string' && query.trim() && query.length <= 200) {
              musicAttempted = true
              value = await playMusic(query)
            }
            output = { type: 'text', value }
          } else {
            output = (await executeMemoryTool(tc, opts.onProfileUpdate)).output
          }
          toolResults.push({
            type: 'tool-result',
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            output,
          })
        }
        conversationMessages.push({ role: 'tool', content: toolResults })
      }

      if (!abortController.signal.aborted && !interruptedRef.current && streamBuf.trim()) {
        const clean = streamBuf.replace(/\[[^\]]*\]/g, '').replace(/\s+/g, ' ').trim()
        enqueueSentence(clean, streamEmotion)
      }

      if (abortController.signal.aborted) return

      // При прерывании сохраняем частичную реплику Yukai в истории.
      if (full) setMessages(prev => [...prev, { role: 'assistant', content: full, thread }])
      setStreaming('')

      if (!interruptedRef.current) {
        // Плагины обрабатывают финальный ответ (теги, извлечение слов и т.п.)
        for (const plugin of opts.plugins) {
          try {
            plugin.onChatResponse?.(full, thread)
          } catch (err) {
            console.error(`[chat] plugin ${plugin.id} onChatResponse failed:`, err)
          }
        }
      }

      streamDone = true
      if (playbackPromise) await playbackPromise
    } catch (e) {
      // AbortError от interrupt() — не ошибка, просто выходим молча.
      if (abortController.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) {
        streamDone = true
      } else if (interruptedRef.current) {
        streamDone = true
      } else {
        setError(e instanceof Error ? e.message : String(e))
        streamDone = true
      }
    } finally {
      if (abortRef.current === abortController) {
        setLoading(false)
        abortRef.current = null
      }
      if (currentQueueRef.current === audioQueue) currentQueueRef.current = null
    }

    return full
  }

  return {
    messages,
    thread: (id: string) => ({
      messages: messages.filter(m => m.thread === id),
      streaming: activeThread === id ? streaming : '',
      loading: activeThread === id && loading,
      error: activeThread === id ? error : null,
    }),
    localMessage,
    setMessages,
    streaming,
    loading,
    speaking,
    error,
    send,
    interrupt,
  }
}
