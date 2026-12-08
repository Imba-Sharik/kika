'use client'

import { useEffect, useRef, useState } from 'react'
import { aiFetch } from '@/shared/api/aiFetch'
import { getAiBaseUrl } from '@/shared/api/strapi'
import type { VadState } from './useMicListener'

type Options = {
  enabled: boolean
  paused: boolean
  deviceId?: string
  language: string
  eager: boolean
  onSpeech: () => void
  onTranscript: (text: string, confirmation?: Promise<boolean>) => void
}

export function useFishRealtime(options: Options) {
  const latest = useRef(options)
  latest.current = options
  const cleanup = useRef<(() => void) | null>(null)
  const [state, setState] = useState<VadState>('off')
  const [error, setError] = useState<string | null>(null)
  const [lastLatency, setLastLatency] = useState<number | null>(null)
  const speechEnd = useRef<number | null>(null)

  function markPlayback() {
    if (speechEnd.current === null) return
    setLastLatency(performance.now() - speechEnd.current)
    speechEnd.current = null
  }

  function stop() {
    cleanup.current?.()
    setLastLatency(null)
    setState('off')
  }

  async function start() {
    if (cleanup.current || !latest.current.enabled || latest.current.paused) return
    const { deviceId, language, eager } = latest.current
    const controller = new AbortController()
    let socket: WebSocket | undefined
    let context: AudioContext | undefined
    let stream: MediaStream | undefined
    let pending: { text: string; resolve: (valid: boolean) => void } | undefined
    const dispose = () => {
      pending?.resolve(false)
      speechEnd.current = null
      cleanup.current = null
      controller.abort()
      socket?.close()
      stream?.getTracks().forEach(track => track.stop())
      if (context) void context.close()
    }
    cleanup.current = dispose
    function fail(message: string) {
      if (controller.signal.aborted) return
      dispose()
      setError(message)
      setState('error')
    }
    setState('loading')
    setError(null)
    try {
      context = new AudioContext({ sampleRate: 16000 })
      await context.resume()
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId ? { ideal: deviceId } : undefined,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
      if (controller.signal.aborted) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      await context.audioWorklet.addModule('/fish-pcm-worklet.js')
      const response = await aiFetch('/fish-realtime/ticket', {
        method: 'POST',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      })
      if (!response.ok) throw new Error(`Fish WebSocket ticket: HTTP ${response.status}`)
      const { ticket } = await response.json()
      if (controller.signal.aborted) return
      const url = new URL(`${getAiBaseUrl()}/fish-realtime`)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      url.search = new URLSearchParams({ ticket, language, rate: String(context.sampleRate), eager: eager ? '1' : '0' }).toString()
      const relay = new WebSocket(url)
      socket = relay
      const worklet = new AudioWorkletNode(context, 'fish-pcm-capture', { numberOfOutputs: 0 })
      let ready = false
      let lastInputAt: number | null = null
      worklet.port.onmessage = ({ data }) => {
        if (!ready || relay.readyState !== WebSocket.OPEN || relay.bufferedAmount >= 65_536) return
        const samples = new Int16Array(data)
        const energy = samples.reduce((sum, sample) => sum + sample * sample, 0)
        if (energy > samples.length * (0.008 * 32768) ** 2) lastInputAt = performance.now()
        relay.send(data)
      }
      context.createMediaStreamSource(stream).connect(worklet)
      relay.onmessage = ({ data }) => {
        if (controller.signal.aborted) return
        const message = JSON.parse(data)
        if (message.type === 'ready') {
          ready = true
          setState('listening')
        } else if (message.type === 'error') {
          fail(message.message)
        } else if (message.type === 'user_turn_taken' || message.type === 'turn_resumed') {
          pending?.resolve(false)
          pending = undefined
          speechEnd.current = null
          setState('speech')
          latest.current.onSpeech()
        } else if (message.type === 'eager_end_of_turn' && eager && message.text && !pending) {
          const promise = new Promise<boolean>(resolve => { pending = { text: message.text, resolve } })
          latest.current.onTranscript(message.text, promise)
        } else if (message.type === 'committed') {
          setState('listening')
          const text = message.userTurn ? message.text : undefined
          const same = !!text && pending?.text === text
          pending?.resolve(same)
          pending = undefined
          if (!text) return
          speechEnd.current = lastInputAt !== null && performance.now() - lastInputAt < 4000 ? lastInputAt : null
          lastInputAt = null
          setLastLatency(null)
          if (!same) latest.current.onTranscript(text)
        }
      }
      relay.onerror = () => fail('Fish ASR WebSocket: локальное соединение не установилось')
      relay.onclose = () => fail('Fish ASR WebSocket: соединение закрыто')
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err))
    }
  }

  useEffect(() => {
    if (!options.enabled || options.paused) {
      cleanup.current?.()
      setState('off')
    }
  }, [options.enabled, options.paused])
  useEffect(() => () => cleanup.current?.(), [])

  return { state, error, start, stop, lastLatency, markPlayback, vadProbability: 0, toggle: () => cleanup.current ? stop() : void start() }
}
