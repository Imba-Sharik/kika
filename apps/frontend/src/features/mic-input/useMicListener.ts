'use client'

import { useEffect, useRef, useState } from 'react'
import { aiFetch } from '@/shared/api/aiFetch'

export type VadState = 'off' | 'loading' | 'listening' | 'speech' | 'transcribing' | 'error'

type Options = {
  onTranscript: (text: string) => void
  onSpeechChange?: (speaking: boolean) => void
  paused?: boolean
  language?: string
  deviceId?: string
  // Порог срабатывания VAD: 0.3 (низкий = чувствительный, ловит тихий голос + шум) …
  // 0.9 (высокий = только уверенная речь). Дефолт 0.4 — компромисс для тихой комнаты.
  vadThreshold?: number
  // Динамический hint для Whisper (например список английских слов из текущей
  // English-сессии). Передаётся в /stt как extraHint, конкатенируется к языковому prompt
  // на бэке. Без этого Whisper транскрибирует английские слова как русские фонемы.
  // Функция вызывается на каждой записи, чтобы получить свежий список (плагин может обновиться).
  getSttHint?: () => string | undefined
}

type MicVADInstance = {
  start: () => void
  pause: () => void
  destroy: () => void
  setOptions: (update: { positiveSpeechThreshold?: number; negativeSpeechThreshold?: number }) => void
}

// VAD-хук для микрофона оверлея, UI подключается отдельно.
// Возвращает state + управление. Рисовать можно как угодно.
export function useMicListener({
  onTranscript,
  onSpeechChange,
  paused,
  language = 'ru',
  deviceId,
  vadThreshold = 0.4,
  getSttHint,
}: Options) {
  const [state, setState] = useState<VadState>('off')
  const [error, setError] = useState<string | null>(null)
  // Текущая Silero-вероятность (0-1) что юзер говорит прямо сейчас. Это ТА ЖЕ шкала,
  // что и `positiveSpeechThreshold` — полезно для UI-полоски «настройка чувствительности».
  const [vadProbability, setVadProbability] = useState(0)
  const vadRef = useRef<MicVADInstance | null>(null)
  const stateRef = useRef<VadState>('off')
  const pausedRef = useRef<boolean>(!!paused)
  const transcribingRef = useRef<boolean>(false)
  const startAttemptRef = useRef(0)
  const utilsRef = useRef<{ encodeWAV: (a: Float32Array) => ArrayBuffer } | null>(null)
  const onTranscriptRef = useRef(onTranscript)
  // Аналогично onTranscript — MicVAD.new() вызывается один раз в start(), так что
  // callback захватывается закрытием. Без ref barge-in ломается: onSpeechChange
  // читает state Кики из момента включения мика, а не из текущего рендера.
  const onSpeechChangeRef = useRef(onSpeechChange)
  // language через ref — иначе sendAudio замораживается на закрытии при start(),
  // и при смене UI-локали STT продолжает слать прежний (часто 'en' default).
  const languageRef = useRef(language)
  // Аналогично — getSttHint захватывается замыканием при start().
  const getSttHintRef = useRef(getSttHint)

  function setStateBoth(s: VadState) {
    if (s === 'off' && stateRef.current !== 'off') {
      // Диагностика: откуда пришло выключение мика (сам юзер или баг)
      console.trace('[mic] state → off (from:', stateRef.current, ')')
    }
    stateRef.current = s
    setState(s)
  }

  useEffect(() => {
    onTranscriptRef.current = onTranscript
  }, [onTranscript])

  useEffect(() => {
    onSpeechChangeRef.current = onSpeechChange
  }, [onSpeechChange])

  // eslint-disable-next-line react-hooks/set-state-in-effect -- ref-обновление, не setState
  useEffect(() => {
    languageRef.current = language
  }, [language])

  // eslint-disable-next-line react-hooks/set-state-in-effect -- ref-обновление, не setState
  useEffect(() => {
    getSttHintRef.current = getSttHint
  }, [getSttHint])

  // Живое обновление порога — без перезапуска VAD. setOptions пробрасывает
  // новые значения во frame-processor, следующий frame уже использует их.
  useEffect(() => {
    const vad = vadRef.current
    if (!vad) return
    vad.setOptions({
      positiveSpeechThreshold: vadThreshold,
      negativeSpeechThreshold: Math.max(0.1, vadThreshold * 0.6),
    })
  }, [vadThreshold])

  useEffect(() => {
    pausedRef.current = !!paused
    const vad = vadRef.current
    if (!vad) return
    if (paused) {
      vad.pause()
    } else if (state === 'listening' || state === 'speech') {
      vad.start()
    }
  }, [paused, state])

  useEffect(() => {
    return () => {
      vadRef.current?.destroy()
      vadRef.current = null
    }
  }, [])

  async function sendAudio(audio: Float32Array) {
    if (transcribingRef.current) return
    const utils = utilsRef.current
    if (!utils) return

    transcribingRef.current = true
    setStateBoth('transcribing')
    try {
      const wavBuffer = utils.encodeWAV(audio)
      const blob = new Blob([wavBuffer], { type: 'audio/wav' })
      const form = new FormData()
      form.append('audio', new File([blob], 'speech.wav', { type: 'audio/wav' }))
      form.append('language', languageRef.current)
      const hint = getSttHintRef.current?.()
      if (hint) form.append('extraHint', hint)

      const res = await aiFetch('/stt', { method: 'POST', body: form })
      if (!res.ok) throw new Error(await res.text())
      const { text } = (await res.json()) as { text: string }
      if (text?.trim()) onTranscriptRef.current(text.trim())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      transcribingRef.current = false
      setStateBoth(stateRef.current === 'off' ? 'off' : 'listening')
    }
  }

  async function start() {
    // Старый VAD мог остаться (повторный start из error) — иначе два getUserMedia на один мик
    vadRef.current?.destroy()
    vadRef.current = null
    // Токен попытки: если юзер выключил мик пока грузится VAD (stop() во время 'loading'),
    // stop() бампает счётчик — и созданный VAD надо сразу уничтожить, а не включать.
    const attempt = ++startAttemptRef.current
    setError(null)
    setStateBoth('loading')
    try {
      const mod = await import('@ricky0123/vad-web')
      utilsRef.current = mod.utils

      const vad = await mod.MicVAD.new({
        onSpeechStart: () => {
          if (!pausedRef.current) {
            setStateBoth('speech')
            onSpeechChangeRef.current?.(true)
          }
        },
        onSpeechEnd: (audio) => {
          setStateBoth('listening')
          onSpeechChangeRef.current?.(false)
          void sendAudio(audio)
        },
        onFrameProcessed: (probs) => {
          // Real-time Silero-вероятность — для UI-полоски в настройках.
          // Тикает каждые 32мс (30fps), React батчит рендеры.
          setVadProbability(probs.isSpeech)
        },
        model: 'v5',
        onnxWASMBasePath: '/vad/',
        baseAssetPath: '/vad/',
        positiveSpeechThreshold: vadThreshold,
        // Negative держим на 60% от positive — промежуток для стабильности гистерезиса
        // (исключает дёрганье speech/silence у границы threshold).
        negativeSpeechThreshold: Math.max(0.1, vadThreshold * 0.6),
        // 400мс минимум — короче обычно кашель/клик мыши/стук. Whisper на
        // коротких шумах галлюцинирует «субтитры сделал DimaTorzok» и т.п.
        minSpeechMs: 400,
        preSpeechPadMs: 200,
        // Сколько мс тишины ждём прежде чем считать что юзер договорил.
        // 100мс (раньше) — реживет паузы в речи. 700мс — стандарт как у
        // OpenAI Realtime / ChatGPT voice: даёт договорить, но не слишком медленно.
        redemptionMs: 700,
        // v6 API: аудио получаем сами через getStream, передаём свои constraints
        getStream: async () => {
          const base = { autoGainControl: true, noiseSuppression: true, echoCancellation: true }
          if (!deviceId) return navigator.mediaDevices.getUserMedia({ audio: base })
          try {
            return await navigator.mediaDevices.getUserMedia({
              audio: { ...base, deviceId: { exact: deviceId } },
            })
          } catch (e) {
            // Сохранённый мик отключён / Chromium сменил deviceId → OverconstrainedError
            // (с пустым message — юзер видел просто «Ошибка:»). Падаем на дефолтный мик.
            if (e instanceof Error && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) {
              console.warn('[mic] saved deviceId недоступен, беру дефолтный мик', e.name)
              return navigator.mediaDevices.getUserMedia({ audio: base })
            }
            throw e
          }
        },
      })

      if (attempt !== startAttemptRef.current) {
        vad.destroy()
        return
      }
      vadRef.current = vad
      if (!pausedRef.current) vad.start()
      setStateBoth('listening')
    } catch (e) {
      if (attempt !== startAttemptRef.current) return
      // DOMException от getUserMedia бывает с пустым message — показываем хотя бы name
      setError(e instanceof Error ? e.message || e.name : String(e))
      setStateBoth('error')
    }
  }

  function stop() {
    startAttemptRef.current++
    setError(null)
    vadRef.current?.destroy()
    vadRef.current = null
    setStateBoth('off')
  }

  function toggle() {
    if (stateRef.current === 'off' || stateRef.current === 'error') void start()
    else stop()
  }

  // Ctrl+Z больше не слушаем через window — глобальный хоткей повешен в Electron
  // main process (uIOhook), сигнал приходит через electronAPI.onMicToggle.
  // Overlay-страница сама подключает слушатель и вызывает toggle().

  return { state, error, vadProbability, start, stop, toggle }
}
