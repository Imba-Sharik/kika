// Ответы инструментов предназначены только для локальной истории чата.
const title = item => item && [item.name, item.artists?.map(a => a.name).join(', ')].filter(Boolean).join(' — ')
const normalize = s => s.trim().toLowerCase().replace(/[\s\p{P}]+/gu, '')
const clamp = (n, max) => Math.min(max, Math.max(0, n))

module.exports = function musicTools({ pause, now = Date.now }) {
  let timer
  // Короткие фрагменты Spotify может ещё не вернуть в recently-played.
  // Держим локальную историю только до отключения аккаунта.
  const heard = []
  let navigation
  function remember(track) {
    if (!track?.uri?.startsWith('spotify:track:') || !track.name || heard[0]?.uri === track.uri) return
    heard.unshift({ uri: track.uri, name: title(track) })
    if (heard.length > 50) heard.pop()
  }
  function reset() {
    cancel()
    heard.length = 0
    navigation = undefined
  }
  function cancel() {
    clearTimeout(timer)
    timer = undefined
  }

  async function execute({ name, value, ru }, api, play) {
    const say = (r, e) => ru ? r : e
    const get = async path => {
      const res = await api(path, 'GET')
      if (!res.ok) throw new Error('Spotify request failed')
      return res.status === 204 ? null : res.json()
    }
    const query = typeof value === 'string' ? value.trim().slice(0, 150) : ''
    const number = Number.isInteger(value) ? value : null
    const invalid = say('Уточни команду.', 'Please clarify.')
    const empty = say('Ничего не найдено.', 'No results.')
    const done = say('Готово.', 'Done.')
    const list = items => items.filter(Boolean).slice(0, 10).map(title).join('\n') || empty

    switch (name) {
      case 'sleep_timer': {
        if (number === null || number < 0 || number > 1440) return invalid
        cancel()
        if (!number) return say('Таймер отменён.', 'Timer cancelled.')
        timer = setTimeout(() => { timer = undefined; void pause() }, number * 60000)
        timer.unref()
        return say('Пауза через ' + number + ' мин.', 'Pause in ' + number + ' min.')
      }
      case 'get_queue': return list((await get('me/player/queue')).queue)
      case 'previous_info':
      case 'history_back': {
        const current = await get('me/player')
        const uri = current?.item?.uri
        const recent = navigation && navigation.until > now() && navigation.uri === uri
        if (!recent || name === 'previous_info') {
          const candidates = heard.slice()
          if (candidates[0]?.uri === uri) candidates.shift()
          navigation = { uri, candidates, until: now() + 60000, fetched: false }
        }
        if (!navigation.candidates.length && !navigation.fetched) {
          const data = await get('me/player/recently-played?limit=50')
          const seen = new Set([uri, ...heard.map(t => t.uri)])
          for (const { track } of data.items) {
            if (!track?.uri?.startsWith('spotify:track:') || seen.has(track.uri)) continue
            seen.add(track.uri)
            navigation.candidates.push(track)
          }
          navigation.fetched = true
        }
        const track = navigation.candidates[0]
        if (!track) return say('В истории нет более раннего трека.', 'No earlier track found.')
        if (name === 'previous_info') {
          navigation.reported = true
          return title(track)
        }
        if (navigation.reported && value === 'earlier') {
          navigation.reported = false
          navigation.candidates.shift()
          return execute({ name, ru }, api, play)
        }
        if (!await play(JSON.stringify({ uris: [track.uri] }))) return empty
        navigation.reported = false
        navigation.candidates.shift()
        navigation.uri = track.uri
        navigation.until = now() + 60000
        return '▶ ' + title(track)
      }
      case 'play_history': {
        const day = new Date(now())
        day.setHours(0, 0, 0, 0)
        const before = day.getTime()
        day.setDate(day.getDate() - 1)
        const yesterday = value === 'yesterday'
        const data = await get('me/player/recently-played?limit=50' + (yesterday ? '&before=' + before : ''))
        const tracks = data.items.filter(i => !yesterday || new Date(i.played_at) >= day).map(i => i.track)
        if (yesterday) return list(tracks)
        const combined = [...heard, ...tracks].filter(Boolean)
        return list(combined.filter((t, i) => combined.findIndex(a => a.uri === t.uri) === i))
      }
      case 'add_queue': {
        if (!query) return invalid
        const result = await get('search?' + new URLSearchParams({ q: query, type: 'track', limit: '1' }))
        const track = result.tracks?.items?.[0]
        if (!track?.uri) return empty
        await api('me/player/queue?uri=' + encodeURIComponent(track.uri), 'POST')
        return say('Добавлено в конец очереди: ', 'Added to queue: ') + title(track)
      }
      case 'create_playlist':
        if (!query || query.length > 100) return invalid
        await api('me/playlists', 'POST', JSON.stringify({ name: query, public: false }))
        return say('Создан приватный плейлист «', 'Created private playlist «') + query + '»'
      case 'play_playlist': {
        if (!normalize(query)) return invalid
        const matches = []
        for (let offset = 0; offset < 1000; offset += 50) {
          const page = await get('me/playlists?limit=50&offset=' + offset)
          matches.push(...page.items.filter(p => p?.name && normalize(p.name) === normalize(query)))
          if (!page.next || matches.length > 1) break
        }
        if (!matches.length) return empty
        if (matches.length > 1) return say('Несколько плейлистов с таким названием.', 'Duplicate playlist name.')
        await play(JSON.stringify({ context_uri: matches[0].uri }))
        return '▶ ' + matches[0].name
      }
      case 'transfer_playback': {
        const devices = (await get('me/player/devices')).devices.filter(d => d.id && !d.is_restricted)
        const type = /^(телефон|phone)$/i.test(query) ? 'smartphone' : /^(компьютер|пк|computer|pc)$/i.test(query) ? 'computer' : ''
        const matches = devices.filter(d => type ? d.type.toLowerCase() === type : normalize(d.name) === normalize(query))
        if (matches.length !== 1) return devices.length ? say('Укажи устройство: ', 'Choose device: ') + devices.map(d => d.name).join(', ') : empty
        await api('me/player', 'PUT', JSON.stringify({ device_ids: [matches[0].id] }))
        return '→ ' + matches[0].name
      }
    }

    const player = await get('me/player')
    if (!player) return say('Нет активного плеера.', 'No active player.')
    switch (name) {
      case 'now_playing': return (player.is_playing ? '▶ ' : 'Ⅱ ') + (title(player.item) || empty)
      case 'like_track':
        if (!player.item?.uri?.startsWith('spotify:track:')) return empty
        await api('me/library?uris=' + encodeURIComponent(player.item.uri), 'PUT')
        return '♥ ' + title(player.item)
      case 'adjust_volume':
      case 'set_volume': {
        const device = player.device
        if (number === null || Math.abs(number) > 100) return invalid
        if (!device?.id || device.supports_volume === false || !Number.isFinite(device.volume_percent))
          return say('Плеер не поддерживает регулировку громкости.', 'Volume control unavailable.')
        const level = clamp(name === 'set_volume' ? number : device.volume_percent + number, 100)
        await api('me/player/volume?' + new URLSearchParams({ volume_percent: String(level), device_id: device.id }), 'PUT')
        return say('Громкость ', 'Volume ') + level + '%'
      }
      case 'seek': {
        if (number === null || !player.item?.duration_ms) return invalid
        const pos = clamp((player.progress_ms || 0) + number * 1000, player.item.duration_ms - 1)
        await api('me/player/seek?position_ms=' + pos, 'PUT')
        return Math.floor(pos / 60000) + ':' + String(Math.floor(pos / 1000) % 60).padStart(2, '0')
      }
      case 'repeat':
        if (!['track', 'context', 'off'].includes(value)) return invalid
        await api('me/player/repeat?state=' + value, 'PUT')
        return done
      case 'shuffle':
        if (typeof value !== 'boolean') return invalid
        await api('me/player/shuffle?state=' + value, 'PUT')
        return done
      default: return invalid
    }
  }
  return { execute, cancel, remember, reset }
}
