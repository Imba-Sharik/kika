import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import { decode, encode } from '@msgpack/msgpack'

const { WebSocket, WebSocketServer } = require('ws')
const tickets = new Set<string>()

export function issueFishRealtimeTicket() {
  const ticket = randomUUID()
  tickets.add(ticket)
  setTimeout(() => tickets.delete(ticket), 30_000).unref()
  return ticket
}

export function listenForFishRealtime(server: Server, apiKey: string) {
  const relay = new WebSocketServer({ noServer: true, maxPayload: 32_768 })
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (url.pathname !== '/api/fish-realtime') return
    if (!tickets.delete(url.searchParams.get('ticket') ?? '')) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }

    relay.handleUpgrade(request, socket, head, client => {
      const fish = new WebSocket('wss://api.fish.audio/v1/asr/realtime', {
        headers: { Authorization: `Bearer ${apiKey}`, model: 'transcribe-stream-2' },
        handshakeTimeout: 8000,
      })
      const send = (message: object) => {
        if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message))
      }
      const fail = (message: string) => {
        send({ type: 'error', message })
        client.close()
      }
      const deadline = setTimeout(() => fail('Fish ASR WebSocket: тайм-аут подключения'), 12_000)
      const lifetime = setTimeout(() => client.close(), 15 * 60_000)
      const language = url.searchParams.get('language') ?? 'ru'
      const rate = Number(url.searchParams.get('rate'))
      if (!Number.isInteger(rate) || rate < 8000 || rate > 48000) {
        fail('Fish ASR WebSocket: неверная частота аудио')
      }

      client.on('error', () => client.close())
      client.on('close', () => {
        clearTimeout(deadline)
        clearTimeout(lifetime)
        fish.close()
      })
      let ready = false
      fish.on('open', () => {
        fish.send(encode({
          type: 'config',
          audio: { format: 'pcm_s16le', sample_rate: rate, channels: 1 },
          language_hints: [language],
          turn_detection: { mode: 'auto', eager: url.searchParams.get('eager') === '1' },
          results: { text_format: 'written' },
        }))
      })
      fish.on('message', raw => {
        try {
          const event = decode(raw) as { type?: string; text?: string; user_turn?: boolean; config?: { model?: string } }
          if (event.type === 'session_started') {
            if (event.config?.model !== 'transcribe-stream-2') return fail('Fish ASR: неверная модель')
            ready = true
            clearTimeout(deadline)
            send({ type: 'ready' })
          }
          if (event.type === 'error') fail('Fish ASR WebSocket: ошибка провайдера')
          if (event.type === 'turn_resumed' || event.type === 'user_turn_taken') send({ type: event.type })
          if (event.type === 'committed' || event.type === 'eager_end_of_turn') {
            const text = event.text?.replace(/<\|speaker:\d+\|>/g, '').trim()
            send({ type: event.type, text, userTurn: event.user_turn !== false })
          }
        } catch {
          fail('Fish ASR WebSocket: неверный ответ')
        }
      })
      fish.on('error', () => fail('Fish ASR WebSocket: не удалось подключиться'))
      fish.on('close', () => fail('Fish ASR WebSocket: соединение закрыто'))
      client.on('message', (data, binary) => {
        if (ready && binary && fish.readyState === WebSocket.OPEN && fish.bufferedAmount < 262_144) {
          fish.send(encode({ type: 'audio', data: new Uint8Array(data) }))
        }
      })
    })
  })
}
