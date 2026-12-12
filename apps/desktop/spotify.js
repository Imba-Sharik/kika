const http = require('node:http')
const { randomBytes, createHash } = require('node:crypto')

const redirect = 'http://127.0.0.1:43821/callback'
const random = () => randomBytes(32).toString('base64url')

// Вход через системный браузер. Принимаем только ответ на текущую попытку.
function authorize(clientId, openExternal, localTools, pairing) {
  const state = pairing?.state || random()
  const redirectUri = pairing?.redirectUri || redirect
  const verifier = random()
  const params = new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: redirectUri, state,
    scope: 'user-modify-playback-state user-read-playback-state' + (localTools
      ? ' user-library-modify user-read-recently-played playlist-read-private playlist-read-collaborative playlist-modify-private' : ''),
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    show_dialog: 'true',
  })
  if (pairing) {
    return pairing.getCode('https://accounts.spotify.com/authorize?' + params).then(code => {
      if (!code) throw new Error('Pairing cancelled')
      return { code, code_verifier: verifier, redirect_uri: redirectUri }
    })
  }
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL('http://127.0.0.1' + req.url)
      if (req.method !== 'GET' || url.pathname !== '/callback' || url.searchParams.get('state') !== state) {
        res.writeHead(400, { Connection: 'close' }).end()
        return
      }
      const code = url.searchParams.get('code')
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', Connection: 'close' })
      res.end('Return to Yukai.')
      finish(code)
    })
    const timer = setTimeout(() => finish(), 120000)
    function finish(code) {
      clearTimeout(timer)
      server.close()
      server.closeAllConnections()
      if (code) resolve({ code, code_verifier: verifier, redirect_uri: redirect })
      else reject(new Error('Spotify authorization failed'))
    }
    server.once('error', () => finish())
    server.listen(43821, '127.0.0.1', () => {
      openExternal('https://accounts.spotify.com/authorize?' + params).catch(() => finish())
    })
  })
}

const commands = new Map([['play', 'PUT'], ['pause', 'PUT'], ['next', 'POST'], ['previous', 'POST']])

// Общий модуль Electron и Pi. Токены живут в памяти локального процесса.
module.exports = function createSpotify(clientId, openExternal, localTools = false, options = {}) {
  const tools = require('./music-tools')({ pause: () => spotify('pause') })
  let session
  let busy = false
  let playing = false
  let saved
  let recovery
  let nextCheck = 0
  let retryAfter = 0
  const volume = (id, level) => 'me/player/volume?' + new URLSearchParams({
    device_id: id, volume_percent: String(level),
  })
  async function exchange(fields) {
    const response = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST', body: new URLSearchParams({ client_id: clientId, ...fields }),
      signal: AbortSignal.timeout(15000),
    })
    if (!response.ok) {
      if (response.status === 400) session = undefined
      throw new Error('Spotify token request failed')
    }
    const data = await response.json()
    if (!data.access_token) throw new Error('Missing access token')
    session = {
      access: data.access_token, refresh: data.refresh_token || fields.refresh_token,
      expires: Date.now() + data.expires_in * 1000,
    }
  }

  let deviceName, volumePercent, sample, track, activity, lastError
  function observe(player) {
    const device = player?.device
    deviceName = device?.name
    volumePercent = device?.volume_percent
    const position = player?.progress_ms
    const now = Date.now()
    const item = player?.item
    const image = item?.album?.images?.at(-1)?.url
    track = item?.name && !device?.is_private_session ? {
      name: item.name, artist: item.artists?.map(a => a.name).join(', ') || item.show?.name,
      cover: image?.startsWith('https://i.scdn.co/') ? image : undefined,
      duration: item.duration_ms, position, at: now,
    } : undefined
    const moving = Number.isFinite(position) && (sample && sample.id === device?.id && sample.uri === player.item?.uri
      ? position > sample.position : position > 0)
    playing = !!player?.is_playing && moving && volumePercent !== 0
    if (playing && localTools && !device?.is_private_session) tools.remember(player.item)
    sample = player && { id: device?.id, uri: player.item?.uri, position, at: now }
  }
  const status = error => ({
    connected: Boolean(session), playing: !!session && playing, busy, error,
    track: session && track, activity,
    deviceName: session && deviceName, volumePercent: session && volumePercent,
  })
  async function run(action) {
    const mode = action?.type
    if (mode === 'poll' && (!session || Date.now() < nextCheck)) return status()
    if (mode === 'restore' && !saved) return status()
    if (mode === 'duck' && saved) return status()
    if (Date.now() < retryAfter && action !== 'disconnect') return status(429)
    busy = true
    activity = mode === 'poll' ? undefined : mode === 'play_music' ? 'searching'
      : commands.has(action) || action === 'connect' || action === 'disconnect' ? action : 'working'
    let error
    let message
    try {
      if (action === 'disconnect') {
        tools.reset()
        session = saved = undefined
        observe(null)
        nextCheck = 0
      }
      else if (action === 'connect' && !session) {
        tools.reset()
        const fields = await authorize(clientId, openExternal, localTools, options.pairing)
        await exchange({ grant_type: 'authorization_code', ...fields })
      } else if (session && (commands.has(action) || (localTools && mode === 'music_tool') || ['play_music', 'poll', 'duck', 'restore'].includes(mode))) {
        const search = action?.type === 'play_music'
        if (search && (typeof action.query !== 'string' || !action.query.trim() || action.query.length > 200)) {
          throw new Error('Invalid track query')
        }
        if (Date.now() >= session.expires - 30000) {
          await exchange({ grant_type: 'refresh_token', refresh_token: session.refresh })
        }
        const api = async (path, method, body) => {
          // На Pi не отправляем команды на другой активный плеер пользователя.
          if (options.deviceName && method !== 'GET' && path.startsWith('me/player') &&
              !path.startsWith('me/player/play?device_id=')) {
            if (path === 'me/player') { error = 403; throw new Error('Fixed output') }
            const devices = await api('me/player/devices', 'GET')
            if (!devices.ok) return devices
            const matches = (await devices.json()).devices.filter(d =>
              d.id && !d.is_restricted && d.name === options.deviceName)
            const [route, query] = path.split('?')
            const params = new URLSearchParams(query)
            if (matches.length !== 1 || !matches[0].is_active ||
                (params.has('device_id') && params.get('device_id') !== matches[0].id)) {
              error = 404
              throw new Error('Robot unavailable')
            }
            params.set('device_id', matches[0].id)
            path = route + '?' + params
          }
          const headers = { Authorization: 'Bearer ' + session.access }
          if (body) headers['Content-Type'] = 'application/json'
          const response = await fetch('https://api.spotify.com/v1/' + path, {
            method, headers, body, signal: AbortSignal.timeout(mode === 'poll' ? 3000 : 10000),
          })
          if (response.status === 401) session = saved = undefined
          if (response.status === 429) retryAfter = Date.now() + (Number(response.headers.get('retry-after')) || 30) * 1000
          error = response.ok ? undefined : response.status
          return response
        }
        async function play(body) {
          activity = 'play'
          let targetId
          if (options.deviceName) {
            const list = await api('me/player/devices', 'GET')
            if (!list.ok) return
            const targets = (await list.json()).devices.filter(d =>
              d.id && !d.is_restricted && d.name === options.deviceName)
            if (targets.length !== 1) { error = 404; return }
            targetId = targets[0].id
          }
          let response = await api('me/player/play' + (targetId ? '?device_id=' + encodeURIComponent(targetId) : ''), 'PUT', body)
          if (response.status === 404 && !targetId) {
            const list = await api('me/player/devices', 'GET')
            if (!list.ok) return
            const devices = (await list.json()).devices.filter(d => d.id && !d.is_restricted)
            const computers = devices.filter(d => d.type?.toLowerCase() === 'computer')
            // Не запускаем музыку на случайном телефоне или колонке.
            const target = devices.find(d => d.is_active) || (computers.length === 1 && computers[0])
            if (!target) {
              error = 404
              playing = false
              return
            }
            response = await api('me/player/play?device_id=' + encodeURIComponent(target.id), 'PUT', body)
          }
          if (!response.ok) return
          observe(null)
          const expected = body && JSON.parse(body).uris?.[0]
          for (const delay of [400, 850, 1200]) {
            await new Promise(resolve => setTimeout(resolve, delay))
            const check = await api('me/player', 'GET')
            if (!check.ok) return
            const player = check.status === 204 ? null : await check.json()
            const previous = sample
            observe(player)
            if (playing && previous && (!targetId || targetId === sample.id) && previous.id === sample.id && previous.uri === sample.uri &&
                (!expected || sample.uri === expected || player.item?.linked_from?.uri === expected)) break
            playing = false
          }
          if (!playing) error = volumePercent === 0 ? 'muted' : 'stalled'
          nextCheck = Date.now() + 2000
          return playing
        }
        if (mode === 'music_tool') {
          message = await tools.execute(action, api, play)
          nextCheck = 0
        } else if (['poll', 'duck', 'restore'].includes(mode)) {
          nextCheck = Date.now() + 8000
          const result = await api('me/player', 'GET')
          if (result.ok) {
            const player = result.status === 204 ? null : await result.json()
            if (mode === 'poll' || !sample || Date.now() - sample.at > 500) observe(player)
            const device = player?.device
            const level = device?.volume_percent
            if (mode === 'restore' && saved) {
              // Не перезаписываем ручную регулировку и не трогаем другое устройство.
              if (device?.id !== saved.id || level !== saved.low) saved = undefined
              else if ((await api(volume(saved.id, saved.original), 'PUT')).ok) saved = undefined
            } else if (mode === 'duck' && playing && player?.is_playing && device?.id && device.supports_volume !== false &&
                Number.isInteger(level) && level > 1 && level <= 100) {
              const low = Math.max(1, Math.round(level * 0.2))
              if ((await api(volume(device.id, low), 'PUT')).ok) saved = { id: device.id, original: level, low }
            }
          }
        } else if (search) {
          const params = new URLSearchParams({ q: action.query.trim(), type: 'track', limit: '1' })
          const result = await api('search?' + params, 'GET')
          if (result.ok) {
            const uri = (await result.json()).tracks?.items?.[0]?.uri
            if (!/^spotify:track:[a-zA-Z0-9]{22}$/.test(uri)) error = 'no_match'
            else await play(JSON.stringify({ uris: [uri] }))
          }
        } else if (action === 'play') {
          await play()
        } else if ((await api('me/player/' + action, commands.get(action))).ok) {
          nextCheck = 0
          if (action === 'pause') playing = false
        }
      } else error = 400
    } catch {
      error ??= 500
    } finally {
      busy = false
      activity = undefined
      if (mode !== 'poll') lastError = error
      else if (playing && ['muted', 'stalled', 404].includes(lastError)) lastError = undefined
    }
    return { ...status(error), message: error ? undefined : message }
  }

  // Сериализуем смену громкости, чтобы быстрый ответ не потерял восстановление.
  let queue = Promise.resolve()
  function spotify(action) {
    if (action === 'panel') {
      if (busy || !session || Date.now() < nextCheck)
        return Promise.resolve(status(busy ? undefined : lastError))
      return spotify({ type: 'poll' }).then(result => ({ ...result, error: result.error ?? lastError }))
    }
    if (action === 'status' || (busy && action?.type === 'poll')) return Promise.resolve(status())
    const task = queue.then(async () => {
      if (saved && (action === 'disconnect' || action === 'pause' || ['set_volume', 'adjust_volume', 'transfer_playback'].includes(action?.name))) {
        await run({ type: 'restore' })
      }
      const result = await run(action)
      if (!saved) clearTimeout(recovery)
      else if (action?.type === 'duck' || action?.type === 'restore') {
        clearTimeout(recovery)
        // Страховка при перезагрузке окна или временном сбое сети.
        recovery = setTimeout(() => void spotify({ type: 'restore' }),
          action.type === 'duck' ? 120000 : Math.max(15000, retryAfter - Date.now()))
        recovery.unref()
      }
      return result
    })
    queue = task.catch(() => {})
    return task
  }
  spotify.needsRestore = () => !!saved || busy
  return spotify
}
