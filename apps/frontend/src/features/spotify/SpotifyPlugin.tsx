'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { AudioLines, LoaderCircle, Monitor, Volume2, Pause, Play, SkipBack, SkipForward } from 'lucide-react'
import type { YukaiContext, YukaiPlugin } from '../plugin-system/types'
import { STRAPI_API_URL } from '@/shared/api/strapi'
import type { MusicAction } from './voiceCommand'

type Track = { name: string; artist?: string; cover?: string; duration?: number; position?: number; at: number }
type Status = { track?: Track; activity?: 'searching' | 'working' | 'play' | 'pause' | 'next' | 'previous' | 'connect' | 'disconnect'; connected: boolean; busy: boolean; playing?: boolean; message?: string; error?: number | 'muted' | 'stalled' | 'no_match'; deviceName?: string; volumePercent?: number }
type Bridge = { electronAPI?: { spotify?: (action: string | { type: 'play_music'; query: string } | { type: 'poll' | 'duck' | 'restore' } | (MusicAction & { type: 'music_tool'; ru: boolean })) => Promise<Status | undefined> } }

export function getSpotifyBridge() {
  return typeof window === 'undefined' ? undefined : (window as Window & Bridge).electronAPI?.spotify
}

function SpotifyIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" style={{ display: 'inline-block', verticalAlign: 'middle' }}>
      <circle cx="12" cy="12" r="12" fill="#1ed760" />
      <g fill="none" stroke="#101010" strokeLinecap="round">
        <path d="M5 8.2C9.3 6.9 15.2 7.1 19.1 9.4" strokeWidth="2.1" />
        <path d="M5.9 12C10 10.8 14.2 11.2 17.9 13.2" strokeWidth="1.8" />
        <path d="M6.6 15.6C10 14.8 13.6 15 16.6 16.8" strokeWidth="1.55" />
      </g>
    </svg>
  )
}

function SpotifyPanel({ ctx }: { ctx: YukaiContext }) {
  const common = useTranslations('common')
  return (
    <section aria-label="Spotify" className="flex flex-col overflow-y-auto rounded-lg border border-white/10 text-xs text-white"
      style={{ position: 'absolute', inset: '4px 4px 4px 204px', zIndex: 3, background: 'rgba(13,15,16,.96)', fontFamily: 'system-ui, sans-serif', WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
      <header className="flex items-center gap-2 border-b border-white/10 p-3">
        <SpotifyIcon />
        <strong className="text-sm">Spotify</strong>
        <button type="button" aria-label={common('close')} onClick={() => ctx.ui.closePanel()}
          className="ml-auto size-6 rounded-full bg-white/10 text-base hover:bg-white/20">×</button>
      </header>
      <SpotifyControls ctx={ctx} />
    </section>
  )
}

function clock(ms: number) {
  const seconds = Math.floor(ms / 1000)
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
}

function PlayerInfo({ state }: { state: Status }) {
  const t = useTranslations('plugin.spotify')
  const { track, playing, activity, volumePercent, deviceName } = state
  const ticking = playing && !!track
  const [now, setNow] = useState(0)
  useEffect(() => {
    if (!ticking) return
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [ticking])
  const duration = track?.duration || 0
  const elapsed = track && playing ? Math.max(0, now - track.at) : 0
  const position = Math.min(duration, (track?.position || 0) + elapsed)
  return (
    <div className="w-full min-w-0 rounded-xl border border-white/10 bg-white/5 p-3 text-left">
      <div className="flex items-center gap-3">
        {track?.cover ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={track.cover} alt="" width={54} height={54} referrerPolicy="no-referrer" className="size-[54px] shrink-0 rounded-md" />
        ) : <span className="grid size-[54px] shrink-0 place-items-center rounded-md bg-black/30 text-[#1ed760]"><AudioLines /></span>}
        <div className="min-w-0">
          <div role="status" className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-[#1ed760]">
            {activity && <LoaderCircle size={11} className="animate-spin" />}
            {activity ? t(activity) + '…' : t(!deviceName ? 'idle' : volumePercent === 0 ? 'silent' : playing ? 'playing' : 'paused')}
          </div>
          <div className="truncate text-sm font-semibold" title={track?.name}>{track?.name || deviceName || 'Spotify'}</div>
          <div className="truncate text-gray-300" title={track?.artist}>{track?.artist}</div>
        </div>
      </div>
      {duration > 0 && <div className="mt-2 flex items-center gap-2 text-[10px] tabular-nums text-gray-300">
        {clock(position)}
        <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/20">
          <div className="h-full rounded-full bg-[#1ed760]" style={{ width: (100 * position / duration) + '%' }} />
        </div>
        {clock(duration)}
      </div>}
      {deviceName && <div className="mt-2 flex items-center gap-1.5 text-[11px] text-gray-300">
        <Monitor size={13} /><span className="min-w-0 flex-1 truncate">{deviceName}</span>
        {typeof volumePercent === 'number' && <span className={'flex items-center gap-1 ' + (volumePercent <= 20 ? 'text-amber-300' : '')}>
          <Volume2 size={13} />{volumePercent}%
        </span>}
      </div>}
    </div>
  )
}

function SpotifyControls({ ctx }: { ctx: YukaiContext }) {
  const t = useTranslations('plugin.spotify')
  const [state, setState] = useState<Status>()
  const request = getSpotifyBridge()

  useEffect(() => {
    if (!request) return
    let active = true
    let legacyTrack: Track | undefined
    let refreshAt = 0
    let timer: ReturnType<typeof setTimeout>
    async function check() {
      try {
        // До перезапуска локального Electron читаем название через прежний инструмент.
        const snapshot = await request!('status')
        let result = snapshot
        if (!snapshot?.connected) {
          legacyTrack = undefined
          refreshAt = 0
        } else if ('track' in snapshot) {
          if (!snapshot.busy) result = await request!('panel')
        } else if (spotifyPlugin.playMusic) {
          if (!snapshot.busy && Date.now() >= refreshAt) {
            refreshAt = Date.now() + 8000
            const info = await request!({ type: 'music_tool', name: 'now_playing', ru: false })
            const match = info?.message?.match(/^[▶Ⅱ] (.+?)(?: — (.+))?$/u)
            legacyTrack = match ? { name: match[1], artist: match[2], at: Date.now() } : undefined
            result = info || snapshot
          }
          if (result?.connected) result = { ...result, track: legacyTrack }
        }
        if (active && result) setState(result)
      } catch {
        if (active) setState(prev => ({ ...prev, connected: !!prev?.connected, busy: false, error: 500 }))
      } finally {
        if (active) timer = setTimeout(check, 1000)
      }
    }
    void check()
    return () => { active = false; clearTimeout(timer) }
  }, [request])

  if (!request || !state) return null
  async function run(action: 'play' | 'previous' | 'next' | 'pause' | 'connect' | 'disconnect') {
    if (!request || !state || state.busy) return
    setState({ ...state, busy: true, activity: action, error: undefined })
    try {
      setState(await request(action))
    } catch {
      setState({ ...state, busy: false, error: 500 })
    }
  }

  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-3 text-center">
      {state.connected && <PlayerInfo state={state} />}
      {state.connected && (
        <div className="flex justify-center gap-2">
          {([['previous', SkipBack], ['play', Play], ['pause', Pause], ['next', SkipForward]] as const)
            .map(([action, Icon]) => (
              <button type="button" key={action} aria-label={t(action)} title={t(action)}
                className="rounded-full p-2 hover:bg-white/10 disabled:opacity-50"
                disabled={state.busy} onClick={() => run(action)}>
                <Icon size={16} />
              </button>
            ))}
        </div>
      )}
      {state.connected && <button type="button" className="text-[#1ed760] underline"
        onClick={() => ctx.ui.openExternal('https://open.spotify.com/')}>Spotify Web Player ↗</button>}
      {state.error && <p role="alert" className="mt-2 text-red-300">
        {typeof state.error === 'string' ? t(state.error) : state.error === 404 ? t('device') : t(state.error === 403 ? 'premium' : 'error') + ' (' + state.error + ')'}
      </p>}
      {!state.connected && <span className="text-gray-300">Spotify Premium</span>}
      <button type="button" className={state.connected
        ? 'rounded-full border border-white/30 px-4 py-2 text-gray-300 hover:bg-white/10'
        : 'rounded-full bg-[#1ed760] px-6 py-2.5 font-semibold text-black hover:bg-[#3be477] disabled:opacity-50'}
        disabled={state.busy} onClick={() => run(state.connected ? 'disconnect' : 'connect')}>
        {state.activity === 'connect' || state.activity === 'disconnect' ? '…' : t(state.connected ? 'disconnect' : 'connect')}
      </button>
    </div>
  )
}

export const spotifyPlugin: YukaiPlugin = {
  id: 'spotify', name: 'Spotify', icon: <SpotifyIcon />, permissions: [],
  available: () => !!getSpotifyBridge(),
  description: 'Spotify Premium',
  slots: {
    radial: { angle: -26, title: 'Spotify', onClick: ctx => ctx.ui.openPanel('spotify') },
    panel: SpotifyPanel,
  },
  playMusic: process.env.NODE_ENV === 'development' && getSpotifyBridge() &&
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(STRAPI_API_URL) ? async query => {
    const result = await getSpotifyBridge()?.({ type: 'play_music', query })
    if (!result) return 'Spotify unavailable in this build'
    if (result.busy) return 'Spotify is busy'
    if (!result.connected) return 'Connect via the Spotify icon in the radial menu'
    if (result.error === 'stalled') return 'Playback not confirmed. Tell the user to reload Spotify Web Player and press Play there. Do not claim playback started.'
    if (result.error === 'muted') return 'Spotify volume is zero. Ask the user to check player volume.'
    if (result.error === 404) return 'No active player. Open Spotify Web Player from the Spotify panel with the same account and start a track. Do not ask to reconnect.'
    if (result.error === 403) return 'Check Spotify Premium and playback permissions'
    return result.error ? 'Spotify failed: ' + result.error : 'Playback requested successfully'
  } : undefined,
}
