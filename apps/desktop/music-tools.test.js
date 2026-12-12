const test = require('node:test')
const assert = require('node:assert/strict')
const createTools = require('./music-tools')

test('15 музыкальных команд и варианты формулировок', async () => {
  const { parseMusicAction, spelledArtist, musicCommand } = await import('../frontend/src/features/spotify/voiceCommand.ts')
  assert.equal(musicCommand('Yuka, как дела?', true), 'pass')
  assert.equal(spelledArtist('Я имел в виду не [пауза] Aicon, а A-K-O-N.', [{ role: 'user', content: 'Пауза.' }]), 'AKON')
  assert.equal(spelledArtist('Я имел в виду A-K-O-N.', []), undefined)
  const cases = [
    ['Юкай, что сейчас играет?', 'now_playing'],
    ['Какая эта музыка?', 'now_playing'],
    ['Что за песня в видео?', 'recognize_music'],
    ['Громкость 40%', 'set_volume', 40],
    ['Громкость на сто?', 'set_volume', 100],
    ['Включи громкость на сто.', 'set_volume', 100],
    ['Юкай, выстави громкость на 30 процентов.', 'set_volume', 30],
    ['Что играло до этого?', 'previous_info'],
    ['Не, до этого другая была.', 'history_back'],
    ['Потише', 'adjust_volume', -10],
    ['Yuka, чуть-чуть потише.', 'adjust_volume', -5],
    ['Юка, сделай музыку немного погромче, пожалуйста.', 'adjust_volume', 5],
    ['Чуть тише на 15 процентов', 'adjust_volume', -15],
    ['Сделай погромче на 20 процентов', 'adjust_volume', 20],
    ['Перемотай на минуту', 'seek', 60],
    ['Назад на десять секунд', 'seek', -10],
    ['Поставь на повтор', 'repeat', 'track'],
    ['Перемешай', 'shuffle', true],
    ['Добавь в любимые', 'like_track'],
    ['Включи мой Chill', 'play_playlist', 'Chill'],
    ['Следующей поставь Numb', 'add_queue', 'Numb'],
    ['Что дальше?', 'get_queue'],
    ['Что играло вчера?', 'play_history', 'yesterday'],
    ['Переключи на телефон', 'transfer_playback', 'телефон'],
    ['Выключи через полчаса', 'sleep_timer', 30],
    ['Создай плейлист для тренировок', 'create_playlist', 'для тренировок'],
  ]
  for (const [text, name, value] of cases) {
    const cmd = parseMusicAction(text)
    assert.equal(cmd?.name, name, text)
    assert.equal(cmd.value, value, text)
  }
  for (const text of ['Что происходит в видео?', 'Включи Numb', 'Не добавляй в любимые']) {
    assert.equal(parseMusicAction(text), undefined)
  }
})

test('история не дублирует опросы, различает вопрос и команду и очищается при смене аккаунта', async () => {
  const { musicCommand } = await import('../frontend/src/features/spotify/voiceCommand.ts')
  assert.equal(musicCommand('Не, предыдущая песня.', true), 'previous')
  assert.equal(musicCommand('Не включай предыдущую песню.', true), 'pass')
  const tools = createTools({ pause() {} })
  const track = name => ({ name, uri: 'spotify:track:' + name })
  let current = track('C')
  const api = async path => Response.json(path === 'me/player' ? { item: current } : { items: [{ track: track('D') }] })
  const play = async body => {
    current = track(JSON.parse(body).uris[0].split(':').pop())
    tools.remember(current)
    return true
  }
  const run = (name, value) => tools.execute({ name, value, ru: true }, api, play)
  for (const name of ['A','B','B','C']) tools.remember(track(name))
  assert.equal(await run('previous_info'), 'B')
  assert.equal(current.name, 'C')
  assert.equal(await run('history_back'), '▶ B')
  assert.equal(await run('history_back', 'earlier'), '▶ A')
  tools.reset()
  assert.equal(await run('previous_info'), 'D')
})

test('локальные инструменты Spotify: запросы, границы громкости, очередь и выбор устройства', async () => {
  const commands = []
  const track = { name: 'Song', uri: 'spotify:track:123', duration_ms: 90000, artists: [{ name: 'Artist' }] }
  const device = { id: 'abc', name: 'Phone', type: 'Smartphone', volume_percent: 95 }
  const api = async (path, method, body) => {
    if (method !== 'GET') {
      commands.push([path, method, body && JSON.parse(body)])
      return new Response(null, { status: 204 })
    }
    if (path.startsWith('search?')) return Response.json({ tracks: { items: [track] } })
    if (path.startsWith('me/playlists?')) return Response.json({ items: [{ name: 'Chill', uri: 'spotify:playlist:chill' }] })
    if (path.startsWith('me/player/recently-played')) return Response.json({ items: [{ track }] })
    if (path === 'me/player/devices') return Response.json({ devices: [device] })
    if (path === 'me/player/queue') return Response.json({ queue: [track] })
    assert.equal(path, 'me/player')
    return Response.json({ item: track, progress_ms: 10000, device, is_playing: true })
  }
  const tools = createTools({ pause: () => assert.fail() })
  const run = (name, value) => tools.execute({ name, value, ru: true }, api, body => commands.push(JSON.parse(body)))
  for (const key of ['now_playing', 'get_queue', 'play_history']) assert.match(await run(key), /Song — Artist/)
  await run('adjust_volume', 10)
  assert.match(commands.pop()[0], /volume_percent=100/)
  await run('set_volume', 20)
  assert.match(commands.pop()[0], /volume_percent=20/)
  await run('seek', -30)
  assert.equal(commands.pop()[0], 'me/player/seek?position_ms=0')
  await run('shuffle', false)
  assert.equal(commands.pop()[0], 'me/player/shuffle?state=false')
  await run('repeat', 'track')
  assert.equal(commands.pop()[0], 'me/player/repeat?state=track')
  await run('like_track')
  assert.equal(commands.pop()[1], 'PUT')
  await run('play_playlist', 'chill')
  assert.deepEqual(commands.pop(), { context_uri: 'spotify:playlist:chill' })
  await run('create_playlist', 'My Mix')
  assert.deepEqual(commands.pop()[2], { name: 'My Mix', public: false })
  await run('add_queue', 'Song')
  assert.match(commands.pop()[0], /^me\/player\/queue\?uri=/)
  await run('transfer_playback', 'телефон')
  assert.deepEqual(commands.pop()[2], { device_ids: ['abc'] })
  await run('transfer_playback', 'пк')
  assert.equal(commands.length, 0)
  await run('sleep_timer', 1)
  assert.match(await run('sleep_timer', 0), /отменён/)
})
