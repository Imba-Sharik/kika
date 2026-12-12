// Fish может вернуть имя и продолжение разными сегментами.
export const wakePrefix = /^[\s\p{P}]*(?:(?:эй|hey)[\s\p{P}]+)?(?:ю[\s-]?ка(?:й(?:ка)?)?|юки|yu[\s-]?ka[iy]?|ユカイ|유카이|尤凯)(?=$|[\s\p{P}]|停止|暂停)/iu

// После ошибочной паузы пользователь может уточнить имя артиста по буквам.
export function spelledArtist(text: string, history: readonly { role: string; content: unknown }[]) {
  if (!/имел[аи]? в виду|я сказал[а]?|по буквам|i meant/iu.test(text)) return
  const letters = text.match(/(?:^|[\s,])([a-z](?:\s*[-–—.]\s*[a-z]){2,15})[.!?]*$/i)
  if (!letters || !history.slice(-6).some(m => m.role === 'user' && typeof m.content === 'string' &&
    (musicTrigger.test(m.content) || musicCommand(m.content, true) === 'pause'))) return
  return letters[1].replace(/[^a-z]/gi, '').toUpperCase()
}

export function musicCommand(text: string, playing: boolean) {
  const addressed = wakePrefix.test(text)
  const words = text.replace(wakePrefix, '').replace(/[\p{P}\s]+/gu, ' ').trim()
    .replace(/^(?:пожалуйста|please) | (?:пожалуйста|please)$/giu, '')
  if (!words && addressed && playing) return 'wake'
  if (/^(?:стоп|пауза|на паузу|(?:останови|выключи|остановить|прекрати)(?: музыку| песню| трек| спотифай| spotify)?|поставь (?:(?:музыку|трек|песню) )?на паузу|(?:pause|stop)(?: the)?(?: music| spotify)?|停止|暂停|一時停止|멈춰|pausa|pause la musique|musik aus)$/iu.test(words)) return 'pause'
  if (/^(?:следующ(?:ий|ая|ую)(?: трек| песня| песню)?|переключи (?:трек|песню)|next(?: track| song)?)$/iu.test(words)) return 'next'
  if (/^(?:(?:не|нет|давай) )?(?:(?:включи|поставь|верни) )?(?:предыдущ(?:ий|ая|ую)(?: трек| песня| песню)?|прошл(?:ый трек|ая песня|ую песню)|previous(?: track| song)?)$/iu.test(words) &&
      !/^не (?:включи|поставь|верни)/iu.test(words)) return 'previous'
  return 'pass'
}

const musicTrigger = /включи|поставь|запусти|проиграй|спотифай|spotify|\bplay\b|再生|播放|재생|reproduce|toca\b|joue\b|spiel\b/i

export function isMusicRequest(text: string, history: readonly { role: string; content: unknown }[]) {
  if (musicTrigger.test(text)) return true
  const last = history.at(-1)
  if (last?.role !== 'assistant' || typeof last.content !== 'string') return false
  // Короткий ответ на вопрос о выборе песни, например «Numb».
  return text.trim().length <= 100 && /[?？]/.test(last.content) &&
    /включить|поставить|трек|песн|композиц|what.*play|which.*(song|track)/i.test(last.content) &&
    history.slice(-6).some(m => m.role === 'user' && typeof m.content === 'string' && musicTrigger.test(m.content))
}


export type MusicAction = {
  name: 'now_playing' | 'recognize_music' | 'set_volume' | 'adjust_volume' | 'seek' |
    'repeat' | 'shuffle' | 'like_track' | 'play_playlist' | 'add_queue' | 'get_queue' |
    'play_history' | 'previous_info' | 'history_back' | 'transfer_playback' | 'sleep_timer' | 'create_playlist' | 'play'
  value?: number | string | boolean
}

const numbers: Record<string, number> = {
  одну: 1, один: 1, две: 2, два: 2, три: 3, пять: 5, десять: 10, пятнадцать: 15,
  двадцать: 20, тридцать: 30, сорок: 40, пятьдесят: 50, шестьдесят: 60,
  семьдесят: 70, восемьдесят: 80, девяносто: 90, сто: 100,
}

// Частые команды не требуют LLM. Аргументы имён сохраняем без изменения регистра.
export function parseMusicAction(text: string, history: readonly { role: string; content: unknown }[] = []): MusicAction | undefined {
  const raw = text.replace(wakePrefix, '').replace(/^[\s\p{P}]+|[\s.!?,]+$/gu, '')
    .replace(/^(?:пожалуйста|можешь|давай|please)[, ]+|[, ]+(?:пожалуйста|please)$/giu, '')
  const s = raw.toLowerCase().split(/\s+/).map(w => Object.hasOwn(numbers, w) ? numbers[w] : w).join(' ')
  const phrase = s.replace(/[,—]+/g, ' ').replace(/\s+/g, ' ')
  if (/^(?:а )?(?:что (?:было|играло|звучало) (?:до этого|перед этим|раньше)|какая (?:была )?(?:предыдущая|прошлая) песня|как называлась предыдущая песня|какой (?:был )?предыдущий трек|what played before)$/.test(phrase))
    return { name: 'previous_info' }
  if (/^(?:(?:не|нет|а) )?(?:до этого другая была|до этого|ещ[её] раньше|ещ[её] одну назад|перед ней|предыдущую тогда|включи ту что была до этого)$/.test(phrase))
    return { name: 'history_back' }
  if (/^(?:распознай|определи|узнай|зашазамь)(?: .+)?$/.test(s) && /песн|музык|трек|играет|шазам/.test(s) ||
      /^(?:что|какая|какой).*(?:музык|песн|трек|играет).*(?:в видео|на видео|в ролике|на ютубе)|^recognize (?:song|music)$/.test(s)) return { name: 'recognize_music' }
  if (/^(?:какая (?:сейчас )?музыка играет|что за (?:песня|музыка|трек) играет|что это за (?:песня|музыка|трек)|кто (?:это )?по[её]т)$/.test(s)) return { name: 'now_playing' }
  if (/^(?:(?:что|какая|какой|кто) (?:за |сейчас |это |эта |тут )*(?:играет|песня|музыка|трек|по[её]т|исполняет)(?: сейчас| в spotify| в спотифай)?|назови (?:песню|трек|исполнителя)|what(?:'s| is) playing|now playing)$/.test(s)) return { name: 'now_playing' }
  if (/^(?:продолжи(?: музыку)?|возобнови(?: воспроизведение| музыку)?|сними с паузы|resume|(?:включи|запусти|поставь) (?:музыку|спотифай|spotify)(?: снова| опять)?|play music)$/.test(phrase)) return { name: 'play' }
  // «Включи её» после обсуждения громкости. Пропускаем короткое подтверждение.
  if (/^(?:а теперь |теперь )?(?:включи|запусти|продолжи) (?:е[её]|его|обратно|снова)$/.test(phrase)) {
    for (const { role, content } of history.slice(-6).reverse()) {
      if (typeof content !== 'string') continue
      if (/музык|спотифай|spotify|песн|трек|громкост|воспроизведени/iu.test(content)) return { name: 'play' }
      if (role === 'user' && !/^(?:да|ага|угу|ок|хорошо|давай)[.!?]*$/iu.test(content.trim())) break
    }
  }
  const level = s.match(/^(?:(?:включи|сделай|поставь|установи|выстави|подними|увеличь|уменьши|снизь|верни) )?(?:громкость(?: музыки| spotify| спотифай)?|звук|volume)(?: на| до)? (\d{1,3})(?:\s*%| процентов| процента)?$/)
  if (level) return { name: 'set_volume', value: Number(level[1]) }
  if (/^(?:(?:включи|сделай|поставь|выстави) )?(?:громкость|звук) (?:на максимум|на полную|максимальную)$/.test(s)) return { name: 'set_volume', value: 100 }
  const volumeText = s.replace(/[,]+/g, ' ').replace(/\s+/g, ' ').trim()
  const small = /(?:^| )(?:чуть(?:[-‑– ]чуть)?|немного|слегка|маленько)(?= |$)/u
  const delta = volumeText.replace(small, ' ').replace(/\s+/g, ' ').trim()
    .match(/^(?:(?:сделай|давай|можно|ещ[её]) )*(?:музыку |звук )?(потише|тише|погромче|громче|убавь|прибавь|louder|quieter)(?: музыку| звук| громкость)?(?: на (\d+)(?:%| процентов)?)?$/)
  if (delta) {
    const step = delta[2] ? Number(delta[2]) : small.test(volumeText) ? 5 : 10
    return { name: 'adjust_volume', value: /тише|убавь|quieter/.test(delta[1]) ? -step : step }
  }
  const seek = s.match(/^(?:перемотай|отмотай|промотай|назад|впер[её]д|rewind|forward)(?: назад| впер[её]д)?(?: на)? (\d+ )?(минут\S*|секунд\S*|seconds?|minutes?)(?: назад| впер[её]д)?$/)
  if (seek) return { name: 'seek', value: (/назад|отмотай|rewind/.test(s) ? -1 : 1) * Number(seek[1] || 1) * (/^(мин|minute)/.test(seek[2]) ? 60 : 1) }
  if (/^(?:включи повтор|поставь (?:трек |песню )?на повтор|повторяй|repeat|выключи повтор|отключи повтор|повторяй плейлист)$/.test(s)) return { name: 'repeat', value: /выключи|отключи/.test(s) ? 'off' : s.endsWith('плейлист') ? 'context' : 'track' }
  if (/^(?:перемешай(?: музыку| треки| плейлист)?|shuffle|(?:включи|выключи|отключи) (?:шаффл|перемешивание|случайный порядок))$/.test(s)) return { name: 'shuffle', value: !/выключи|отключи/.test(s) }
  if (/^(?:добавь (?:трек |песню |это )?в (?:любимые|избранное)|лайкни(?: трек| песню)?|like (?:this )?(?:song|track))$/.test(s)) return { name: 'like_track' }
  if (/^(?:что дальше|что (?:там |у нас )?в очереди|покажи очередь|како[йя] следующ\S* (?:трек|песня)|show queue)$/.test(s)) return { name: 'get_queue' }
  if (/^(?:что (?:играло|я слушал[а]?)(?: вчера| недавно)?|(?:покажи )?истори[яю] (?:прослушиваний|прослушивания|песен|музыки)|последние (?:песни|треки)|recently played)$/.test(s)) return { name: 'play_history', value: s.includes('вчера') ? 'yesterday' : 'recent' }
  if (/^(?:отмени|выключи) таймер(?: сна)?$/.test(s)) return { name: 'sleep_timer', value: 0 }
  const timer = s.match(/^(?:(?:выключи|останови|поставь на паузу)(?: музыку| плеер)? через|таймер(?: сна)? на|sleep timer) (полчаса|час|\d+ (?:минут\S*|час\S*|minutes?))$/)
  if (timer) return { name: 'sleep_timer', value: timer[1] === 'полчаса' ? 30 : timer[1] === 'час' ? 60 : parseInt(timer[1]) * (timer[1].includes('час') ? 60 : 1) }
  const named: [MusicAction['name'], RegExp][] = [
    ['create_playlist', /^(?:создай (?:новый )?плейлист(?: с названием)?|create playlist) (.+)$/i],
    ['play_playlist', /^(?:(?:включи|поставь|запусти) (?:мой )?(?:плейлист )?|play playlist )(.+)$/i],
    ['add_queue', /^(?:добавь в очередь|следующей поставь|поставь следующим|queue) (.+)$/i],
    ['add_queue', /^добавь (.+) в очередь$/i],
    ['transfer_playback', /^(?:переключи|перенеси|переведи)(?: музыку| воспроизведение)? на (.+)$/i],
  ]
  for (const [name, pattern] of named) {
    if (name === 'play_playlist' && !/плейлист |мой |playlist /i.test(raw)) continue
    const match = raw.match(pattern)
    if (match) return { name, value: match[1].replace(/^[«"“]|[»"”]$/g, '') }
  }
}
