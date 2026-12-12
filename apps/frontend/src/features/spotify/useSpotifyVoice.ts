import { useEffect, useRef } from 'react'
import { getSpotifyBridge, spotifyPlugin } from './SpotifyPlugin'
import { musicCommand, parseMusicAction } from './voiceCommand'

export function useSpotifyVoice(enabled: boolean, interrupt: () => void,
  log: (role: 'user' | 'assistant', text: string) => void, locale: string,
  recognize?: () => Promise<string | null>) {
  const ru = locale === 'ru'
  const request = enabled && spotifyPlugin.playMusic ? getSpotifyBridge() : undefined
  const playing = useRef(false)
  const connected = useRef(false)
  const historyUntil = useRef(0)
  useEffect(() => {
    if (!request) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      const state = await request?.({ type: 'poll' }).catch(() => undefined)
      if (disposed) return
      if (state) {
        connected.current = state.connected
        playing.current = !!state.playing
      }
      timer = setTimeout(poll, 1000)
    }
    void poll()
    return () => {
      disposed = true
      clearTimeout(timer)
      connected.current = playing.current = false
    }
  }, [request])

  // Громкость Spotify сохраняется между сеансами. Меняем её только по команде пользователя.
  function consume(text: string, artist?: string, history?: readonly { role: string; content: unknown }[]) {
    const action = parseMusicAction(text, history)
    const reply = (message: string) => log('assistant', message)
    const failed = ru ? 'Не удалось выполнить команду.' : 'Command failed.'
    if (action?.name === 'recognize_music' && recognize) {
      interrupt()
      log('user', text)
      reply(ru ? 'Слушаю звук компьютера 6 секунд…' : 'Listening to desktop audio for 6 seconds…')
      void recognize().then(result => reply(result || (ru ? 'Не удалось распознать трек.' : 'Track not recognized.'))).catch(() => reply(failed))
      return true
    }
    if (!request || (!connected.current && action?.name !== 'play')) return false
    if (artist && spotifyPlugin.playMusic) {
      interrupt()
      log('user', text)
      void spotifyPlugin.playMusic(artist).then(result => {
        reply(result === 'Playback requested successfully' ? '▶ ' + artist : result)
      }).catch(() => reply(failed))
      return true
    }
    if (action?.name === 'history_back' && Date.now() > historyUntil.current &&
        !/другая была|одну назад|предыдущую|включи ту/i.test(text)) return false
    const command = action ? 'tool' : musicCommand(text, playing.current)
    if (command === 'pass') return false
    log('user', text)
    if (command === 'wake') {
      reply(ru ? 'Слушаю.' : 'Listening.')
      return true
    }
    interrupt()
    const back = command === 'previous' || action?.name === 'history_back'
    historyUntil.current = back || action?.name === 'previous_info' ? Date.now() + 60000 : 0
    const input = back ? { type: 'music_tool' as const, name: 'history_back' as const, ru,
      value: action?.name === 'history_back' ? 'earlier' : 'previous' }
      : action ? action.name === 'play' ? 'play' : { ...action, type: 'music_tool' as const, ru } : command
    void request(input).then(result => {
      if (!result) return reply(failed)
      if (!result.connected) return reply(ru ? 'Нажми значок Spotify в круговом меню и подключи аккаунт.' : 'Connect via the Spotify icon in the radial menu.')
      if (result.error === 'muted') return reply(ru ? 'Громкость Spotify на нуле.' : 'Spotify is muted.')
      if (result.error === 'stalled' || (input === 'play' && !result.error && !result.playing))
        return reply(ru ? 'Трек не запустился. Обнови вкладку Spotify и нажми Play.' : 'Playback stalled. Reload Spotify and press Play.')
      if (result.error === 404) return reply(ru ? 'Открой плеер Spotify и включи трек.' : 'Start playback in Spotify.')
      if (result.error === 403) return reply(ru ? 'Проверь права Spotify и переподключи аккаунт.' : 'Check Spotify permissions and reconnect.')
      if (result.error) return reply(failed + ' (' + result.error + ')')
      playing.current = !!result.playing
      reply(result.message || (command === 'pause' ? 'Ⅱ ' : command === 'next' ? '⏭ ' : command === 'previous' ? '⏮ ' : '▶ ') + 'Spotify')
    }).catch(() => reply(failed))
    return true
  }

  return { consume }
}
