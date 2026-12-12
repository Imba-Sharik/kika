const test = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const createSpotify = require('./spotify')

test('panel обновляет трек после переключения и скрывает приватные данные', async t => {
  const client = createSpotify('test', null, false, {
    pairing: { state: 'fake', redirectUri: 'https://example.org', getCode: async () => 'fake' },
  })
  let reads = 0
  t.mock.method(global, 'fetch', async url => {
    if (url.endsWith('/token')) return Response.json({ access_token: 'fake', expires_in: 3600 })
    if (url.endsWith('/next')) return new Response(null, { status: 204 })
    reads++
    return Response.json({
      device: { id: '1', name: 'Chrome', volume_percent: 20, is_private_session: reads > 1 },
      is_playing: true, progress_ms: 12000,
      item: { name: 'Numb', artists: [{ name: 'Linkin Park' }], duration_ms: 185000,
        album: { images: [{ url: 'https://i.scdn.co/image/example' }] } },
    })
  })
  await client('connect')
  const panel = await client('panel')
  assert.equal(panel.track.name, 'Numb')
  assert.equal(panel.track.artist, 'Linkin Park')
  assert.equal(panel.track.position, 12000)
  assert.equal(panel.volumePercent, 20)
  await client('panel')
  assert.equal(reads, 1)
  await client('next')
  assert.equal((await client('panel')).track, undefined)
  assert.equal(reads, 2)
  await client('disconnect')
  assert.equal((await client('panel')).deviceName, undefined)
})

test('PKCE, проверка state, обновление токена и отключение', async t => {
  const http = global.fetch
  let challenge
  let count = 0
  t.mock.method(global, 'fetch', async (url, options) => {
    count++
    if (count === 1) {
      assert.equal(options.body.get('code'), 'ok')
      assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'), challenge)
      return Response.json({ access_token: 'old', refresh_token: 'refresh', expires_in: 0 })
    }
    if (count === 2) {
      assert.equal(options.body.get('refresh_token'), 'refresh')
      return Response.json({ access_token: 'new', expires_in: 3600 })
    }
    assert.equal(options.headers.Authorization, 'Bearer new')
    if (url.endsWith('/devices')) return Response.json({ devices: [] })
    assert.equal(url, 'https://api.spotify.com/v1/me/player/play')
    assert.equal(options.method, 'PUT')
    return new Response(null, { status: 404 })
  })
  const spotify = createSpotify('test', async url => {
    const params = new URL(url).searchParams
    challenge = params.get('code_challenge')
    const callback = params.get('redirect_uri') + '?code=ok&state='
    assert.equal((await http(callback + 'invalid')).status, 400)
    await http(callback + params.get('state'))
  })
  assert.equal((await spotify('connect')).connected, true)
  assert.equal((await spotify('play')).error, 404)
  assert.equal((await spotify('disconnect')).connected, false)
  assert.equal((await spotify('play')).connected, false)
  assert.equal(count, 4)
})

test('play_music выбирает трек, не запускает плеер при пустой выдаче и передаёт ошибку устройства', async t => {
  const http = global.fetch
  const uri = 'spotify:track:0123456789012345678901'
  const action = { type: 'play_music', query: 'Linkin Park & Jay-Z Numb' }
  let match = false
  let plays = 0
  let progress = 0
  t.mock.method(global, 'fetch', async (url, options) => {
    if (url.startsWith('https://accounts.spotify.com/')) {
      return Response.json({ access_token: 'test', expires_in: 3600 })
    }
    const path = new URL(url)
    if (path.pathname === '/v1/search') {
      assert.equal(path.searchParams.get('q'), action.query)
      assert.equal(path.searchParams.get('type'), 'track')
      return Response.json({ tracks: { items: match ? [{ uri }] : [] } })
    }
    if (path.pathname === '/v1/me/player') {
      return Response.json({ is_playing: true, progress_ms: plays >= 4 ? 0 : progress += 800,
        item: { uri }, device: { id: 'web', name: 'Chrome', volume_percent: 100 } })
    }
    if (path.pathname === '/v1/me/player/devices') {
      return Response.json({ devices: [{ type: 'Computer', id: 'web' }, { type: 'Speaker', id: 'room' }] })
    }
    assert.equal(path.pathname, '/v1/me/player/play')
    assert.equal(options.method, 'PUT')
    assert.deepEqual(JSON.parse(options.body), { uris: [uri] })
    plays++
    if (plays === 3) assert.equal(path.searchParams.get('device_id'), 'web')
    return new Response(null, { status: plays === 2 ? 404 : 204 })
  })
  const spotify = createSpotify('test', async url => {
    const params = new URL(url).searchParams
    await http(params.get('redirect_uri') + '?code=ok&state=' + params.get('state'))
  })
  assert.equal((await spotify('connect')).connected, true)
  assert.equal((await spotify(action)).error, 'no_match')
  assert.equal(plays, 0)
  match = true
  assert.equal((await spotify(action)).error, undefined)
  assert.equal((await spotify(action)).error, undefined)
  assert.equal(plays, 3)
  const stuck = await spotify(action)
  assert.equal(stuck.error, 'stalled')
  assert.equal(stuck.playing, false)
  assert.equal(stuck.deviceName, 'Chrome')
})

test('приглушение, восстановление, ручная регулировка и пауза', async t => {
  const http = global.fetch
  let level = 65
  let playing = true
  const changes = []
  t.mock.method(global, 'fetch', async url => {
    if (url.startsWith('https://accounts.spotify.com/')) {
      return Response.json({ access_token: 'test', expires_in: 3600 })
    }
    const path = new URL(url)
    if (path.pathname === '/v1/me/player') return Response.json({
      is_playing: playing, progress_ms: Date.now(), device: { id: 'speaker', volume_percent: level },
    })
    if (path.pathname === '/v1/me/player/pause') playing = false
    else {
      assert.equal(path.pathname, '/v1/me/player/volume')
      assert.equal(path.searchParams.get('device_id'), 'speaker')
      level = Number(path.searchParams.get('volume_percent'))
      changes.push(level)
    }
    return new Response(null, { status: 204 })
  })
  const spotify = createSpotify('test', async url => {
    const params = new URL(url).searchParams
    assert.match(params.get('scope'), /user-read-playback-state/)
    await http(params.get('redirect_uri') + '?code=ok&state=' + params.get('state'))
  })
  assert.equal((await spotify('connect')).connected, true)
  assert.equal((await spotify({ type: 'poll' })).playing, true)
  await Promise.all([spotify({ type: 'duck' }), spotify({ type: 'restore' })])
  assert.deepEqual(changes, [13, 65])
  await spotify({ type: 'duck' })
  level = 40
  await spotify({ type: 'restore' })
  assert.equal(level, 40)
  await spotify({ type: 'duck' })
  assert.equal(level, 8)
  assert.equal((await spotify('pause')).playing, false)
  assert.equal(level, 40)
  assert.equal(playing, false)
})

test('разговор и команды без обязательного обращения во время музыки', async () => {
  const { musicCommand, isMusicRequest } = await import('../frontend/src/features/spotify/voiceCommand.ts')
  assert.equal(isMusicRequest('Numb', []), false)
  assert.equal(isMusicRequest('Numb', [
    { role: 'user', content: 'Включи Linkin Park' },
    { role: 'assistant', content: 'Что именно включить из Linkin Park?' },
  ]), true)
  for (const text of ['Юкай, стоп!', 'Ю кай, поставь на паузу.', 'Hey Yukai, stop music', 'Юкай, выключи музыку']) {
    assert.equal(musicCommand(text, true), 'pause')
  }
  assert.equal(musicCommand('Стоп!', true), 'pause')
  assert.equal(musicCommand('Юкай!', true), 'wake')
  assert.equal(musicCommand('Пауза', false), 'pause')
  assert.equal(musicCommand('Как дела?', true), 'pass')
  assert.equal(musicCommand('Следующий трек!', true), 'next')
  assert.equal(musicCommand('Предыдущая песня', true), 'previous')
  assert.equal(musicCommand('Поставь на паузу', true), 'pause')
  assert.equal(musicCommand('Включи Linkin Park', true), 'pass')
  assert.equal(musicCommand('В песне Юкай, стоп', true), 'pass')
  assert.equal(musicCommand('Юкай, какая погода?', true), 'pass')
  assert.equal(musicCommand('Как дела?', false), 'pass')
})
