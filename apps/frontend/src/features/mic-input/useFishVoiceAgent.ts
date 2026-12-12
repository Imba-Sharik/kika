'use client'

import { useEffect, useRef, useState } from 'react'
import type { AgentSession, SessionToken } from '@fishaudio/agent-client'
import { aiFetch } from '@/shared/api/aiFetch'
import type { Emotion } from '@/shared/yukai/persona'
import { fishResponseEmotion } from './fishResponseEmotion'
import { fishPlayback } from './fishPlayback'

export type MicState = 'off' | 'loading' | 'listening' | 'speech' | 'transcribing' | 'error'

export function useFishVoiceAgent({
  enabled, paused, deviceId, onMessage, onEmotion, onInterim,
}: {
  enabled: boolean
  paused: boolean
  deviceId?: string
  onInterim?: (text: string) => void
  onMessage: (role: 'user' | 'assistant', text: string) => boolean | void
  onEmotion: (emotion: Emotion) => void
}) {
  const session = useRef<AgentSession | null>(null)
  const [wanted, setWanted] = useState(true)
  const attempt = useRef(0)
  const [state, setState] = useState<MicState>('off')
  const [error, setError] = useState<string | null>(null)
  const [level, setLevel] = useState(0)
  const [speaking, setSpeaking] = useState(false)
  const [streaming, setStreaming] = useState('')
  const onMessageRef = useRef(onMessage)
  const onInterimRef = useRef(onInterim)
  useEffect(() => { onInterimRef.current = onInterim }, [onInterim])
  useEffect(() => { onMessageRef.current = onMessage }, [onMessage])
  const [sttDiagnostics, setSttDiagnostics] = useState<{
    finalMs: number
    interimMs: number | null
    rttMs: number | null
  } | null>(null)
  const [lastTimings, setLastTimings] = useState<{
    textMs: number
    audioMs: number | null
    fromSpeechEndMs: number | null
  } | null>(null)

  async function start() {
    if (session.current) return
    const current = ++attempt.current
    setState('loading')
    setError(null)
    setSttDiagnostics(null)
    try {
      const response = await aiFetch('/fish-voice/session', { method: 'POST' })
      if (!response.ok) {
        const body = await response.json().catch(() => null)
        const message = typeof body?.error === 'string' ? body.error : body?.error?.message
        throw new Error(typeof message === 'string' ? message : `Fish Voice Agent: HTTP ${response.status}`)
      }
      const sessionToken: SessionToken = await response.json()
      const { AgentSession } = await import('@fishaudio/agent-client')
      const devices = deviceId ? await navigator.mediaDevices.enumerateDevices() : []
      const inputDeviceId = devices.find(device => device.kind === 'audioinput' && device.deviceId === deviceId)?.deviceId
      if (attempt.current !== current) return
      const connected = await AgentSession.start({
        sessionToken,
        audio: inputDeviceId ? { inputDeviceId } : undefined,
      })
      if (attempt.current !== current) {
        await connected.end()
        return
      }
      session.current = connected
      const playback = fishPlayback(volume => connected.setOutputVolume(volume))
      setState('listening')
      let transcriptAt: number | null = null
      let lastInputAt: number | null = null
      let speechEndAt: number | null = null
      let turn = 0
      let handledLocally = false
      let responseEmotion: Emotion = 'neutral'
      let interimAt: number | null = null
      let interimSegment: string | null = null
      // Оценка по уровню входа SDK. Не учитываем эхо во время ответа.
      let sampledAt = 0
      const measureInput = () => {
        if (session.current !== connected) return
        const volume = connected.getInputVolume()
        const now = performance.now()
        playback.sample(now, volume, connected.mode)
        if (now - sampledAt >= 60) {
          sampledAt = now
          setLevel(Math.min(1, volume * 3))
        }
        if (connected.mode !== 'speaking' && volume > 0.008) {
          lastInputAt = performance.now()
        }
        requestAnimationFrame(measureInput)
      }
      requestAnimationFrame(measureInput)

      connected.on('userTranscript', ({ segmentId, text, final }) => {
        if (session.current !== connected || final || !text.trim()) return
        playback.interim(performance.now())
        onInterimRef.current?.(text)
        if (interimSegment === segmentId) return
        interimSegment = segmentId
        interimAt = performance.now()
      })

      connected.on('agentResponseDelta', ({ text }) => {
        if (session.current !== connected || handledLocally) return
        responseEmotion = fishResponseEmotion(text)
        if (connected.mode === 'speaking') onEmotion(responseEmotion)
        setStreaming(text)
        if (!text.trim() || transcriptAt === null) return

        const started = transcriptAt
        const ended = speechEndAt
        transcriptAt = null
        const currentTurn = turn
        const textMs = performance.now() - started
        setLastTimings({ textMs, audioMs: null, fromSpeechEndMs: null })

        const measureAudio = () => {
          if (session.current !== connected || turn !== currentTurn) return
          const audioMs = performance.now() - started
          if (connected.getOutputVolume() > 0.008) {
            setLastTimings({ textMs, audioMs, fromSpeechEndMs: ended === null ? null : started + audioMs - ended })
          } else if (audioMs < textMs + 5000) {
            requestAnimationFrame(measureAudio)
          }
        }
        requestAnimationFrame(measureAudio)
      })
      connected.on('message', ({ role, text }) => {
        if (session.current !== connected || !text.trim()) return
        if (role === 'user') {
          responseEmotion = 'neutral'
          handledLocally = onMessageRef.current('user', text) === true
          playback.finish(handledLocally)
          if (handledLocally) {
            connected.interrupt()
            setState('listening')
            setSpeaking(false)
            setStreaming('')
          }
          turn++
          transcriptAt = performance.now()
          speechEndAt = lastInputAt !== null && transcriptAt - lastInputAt < 3000 ? lastInputAt : null
          lastInputAt = null
          const finalMs = speechEndAt === null ? null : transcriptAt - speechEndAt
          const interimMs = speechEndAt === null || interimAt === null ? null : interimAt - speechEndAt
          interimAt = null
          const measuredTurn = turn
          setSttDiagnostics(finalMs === null ? null : { finalMs, interimMs, rttMs: null })
          const microphone = connected.getRoom()?.localParticipant.audioTrackPublications.values().next().value?.track
          if (finalMs !== null) void microphone?.getRTCStatsReport().then(report => {
            if (!report || session.current !== connected || turn !== measuredTurn) return
            let pairId: string | undefined
            report.forEach(stat => {
              if (stat.type === 'transport' && stat.selectedCandidatePairId) pairId = stat.selectedCandidatePairId
            })
            const rtt = pairId ? report.get(pairId)?.currentRoundTripTime : undefined
            if (typeof rtt === 'number') setSttDiagnostics({ finalMs, interimMs, rttMs: rtt * 1000 })
          }).catch(() => {})
          setLastTimings(null)
        }
        if (role === 'agent') {
          setStreaming('')
          if (!handledLocally) {
            responseEmotion = fishResponseEmotion(text)
            if (connected.mode === 'speaking') onEmotion(responseEmotion)
            onMessageRef.current('assistant', text)
          }
        }
      })
      connected.on('modeChange', mode => {
        if (session.current !== connected) return
        if (handledLocally) return
        setSpeaking(mode === 'speaking')
        setState(mode === 'thinking' ? 'transcribing' : 'listening')
        onEmotion(mode === 'speaking' ? responseEmotion : mode === 'thinking' ? 'thinking' : 'neutral')
      })
      connected.on('error', err => { if (session.current === connected) setError(err.code) })
      connected.on('disconnect', () => {
        if (session.current !== connected) return
        session.current = null
        setSpeaking(false)
        setStreaming('')
        setState('off')
      })
    } catch (err) {
      if (attempt.current !== current) return
      setError(err instanceof Error ? err.message : String(err))
      setState('error')
    }
  }

  function stop() {
    attempt.current++
    const active = session.current
    session.current = null
    if (active) void active.end()
    setError(null)
    setLevel(0)
    setSpeaking(false)
    setStreaming('')
    setState('off')
  }

  useEffect(() => {
    if (!enabled || paused || !wanted) return
    // При смене микрофона и после диктовки подключаемся заново.
    const timer = setTimeout(() => void start(), 0)
    return () => {
      clearTimeout(timer)
      stop()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, paused, wanted, deviceId])

  return {
    state, level, speaking, streaming, lastTimings, sttDiagnostics, error,
    toggle: () => {
      if (!enabled || paused) return
      if (wanted && (state === 'off' || state === 'error')) void start()
      else setWanted(!wanted)
    },
  }
}
