// Вывод JSONL для проверки до генерации. Сеть и платные API не используются.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const stages = ['context', 'direct']
const backgroundStyle = 'apps/frontend/public/english/market/direct-1fdae81cec4d52d8.webp'
const surroundings = new Set((
  'woods hill rooms street building market winter space nature fire field forest village bank river land ground ' +
  'garden desert season valley island sand lake railway church stone grass weather path library mountain yard university ' +
  'city ocean road station airport town hotel farm stream coast rain snow storm outside beach route sky traffic ' +
  'bridge hall window view surface furniture room port laboratory housing table trees construction ' +
  'floor wind court castle factory kitchen air shop shelf scene highway shore direction temple cloud'
).split(' '))
const cast = ['short black hair and an ochre jacket', 'curly dark hair and a red shirt',
  'light brown hair and a blue coat', 'blond hair and a green sweatshirt',
  'short wavy brown hair and round spectacles', 'black hair and a striped sweater']
// Юкай помогает понять выражение лица и жест. Место, явление природы,
// профессия или группа людей лучше читаются без постоянного персонажа.
const withYukai = new Set((
  'into out up under above between around off down close near across through outside beside behind beneath ' +
  'carry bring brought returned give gave got hold holding received sending send sent giving taking took working writing reading ' +
  'sitting stood walked running raised turn turned arms standing sit rest talking listening listen singing smile smiled ' +
  'hear trying tried try reaching reach miss speak hearing spoke speaking saying teach learning think thinking ' +
  'watch watched looked looking observed asked asking ready happy surprised surprise tired glad alone nervous pain sick ill ' +
  'pleased afraid joy happiness fear feeling feelings reaction stress quiet tears lost regret confused dream enjoy wish ' +
  'checking drawing pick break choose carefully clean grow share shared offer offered accept accepted ' +
  'moving show showed showing welcome waiting visit travel pay paying bought eat cook cutting preparing dancing dance playing ' +
  'waited touch heavy light wrong shy sorry worried strange cold warm wearing wear catch help helped fell fall'
).split(' '))

// Точная фраза задаёт значение даже для омонимов. Массовые карточки требуют
// только одного рисунка, служебные слова остаются упражнениями с пропуском.
export function courseEntry(card) {
  if (!card?.kind) return card
  const { word, translation, question, kind } = card
  if (typeof question !== 'string' || question.split('___').length !== 2 ||
      !translation?.trim() || !['text', 'scene', 'direct'].includes(kind)) {
    throw Error('Некорректная карточка ' + word)
  }
  const sentence = question.replace('___', (_, pos) =>
    !pos || word === 'i' ? word[0].toUpperCase() + word.slice(1) : word)
  const entry = { ...card, sense: translation + ' as used in ' + sentence }
  if (kind === 'text') return { ...entry, text: question }
  const actor = surroundings.has(word)
    ? 'Use a wide environmental composition. Show the place or natural phenomenon itself. No foreground person, no presenter, no framed scene.'
    : withYukai.has(word) && !/\b(he|his|boy|man|father|brother|husband|son|men|boys)\b/i.test(sentence)
    ? 'Use Yukai as the adult protagonist. Make the action or expression immediately readable.'
    : 'Show ordinary people only if required by the action. Match the age, gender and occupation in the sentence. If appropriate, give the main person ' + cast[card.rank % cast.length || 0] + '. No recurring mascot, fantasy features, ponytail or horns.'
  const art = kind === 'direct'
    ? { direct: 'Illustrate the target object in this situation: ' + sentence + ' Keep the target itself dominant, not an image of it. Respect the exact count, colour and spatial relations.' }
    : { context: 'Illustrate this exact situation: ' + sentence + ' ' + actor + ' Keep the focus on the target. Convey it with a distinct action or spatial cue. Natural hands and believable poses.' }
  return { ...entry, ...art, ...(card.context ? { context: card.context } : {}), avoid: 'alternative meanings, competing gestures, extra limbs, duplicate characters. Never copy props, keys, furniture or scenery from the style reference unless named in the target situation' }
}

export function readCourse(file) {
  const read = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  if (file) {
    const entries = read(file)
    return Array.isArray(entries) ? entries.map(courseEntry) : entries
  }
  const dir = new URL('../apps/frontend/src/features/english/', import.meta.url)
  const rest = [1, 2, 3].flatMap(n => read(new URL('course/' + n + '.json', dir))).map(courseEntry)
  return [...read(new URL('first100.json', dir)), ...read(new URL('starter.json', dir)), ...rest]
}

const windowsDevice = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/

// Для большого словаря достаточно описания смысла и типа. Авторские сцены имеют приоритет.
function artDirection(row, fail) {
  const { visual, text, context, direct } = row
  if (visual !== undefined && !['object', 'scene', 'text'].includes(visual)) fail('неизвестный тип visual')
  if (text || visual === 'text') {
    if (context || direct || (visual && visual !== 'text')) fail('текстовая карточка не должна содержать картинки')
    return null
  }
  if (!visual) {
    if (!(context || direct) || !row.avoid) fail('для картинки нужны avoid и хотя бы одно из полей context, direct')
    return row
  }
  if (visual === 'scene' && direct) fail('для visual=scene допустима только сцена context')
  return {
    ...row,
    avoid: row.avoid ?? 'alternative meanings of the target and easily confused substitutes',
    context: context ?? (visual === 'object'
      ? 'Yukai naturally uses the target object in an everyday setting. Show its most recognizable shape and keep it clearly visible.'
      : 'Yukai illustrates the target in an everyday situation. Choose one decisive moment with a clear pose, expression and visible cause.'),
    direct: visual === 'object'
      ? direct ?? 'One unmistakable example of the target object, seen from its most distinctive angle in a natural setting.'
      : undefined,
  }
}

function buildJob(row, slug, stage) {
  const { word, sense, avoid } = row
  const character = /\bYukai\b/i.test(row[stage])
  const useBackground = row.kind === 'scene' && !character
  const referenced_image_paths = [useBackground ? backgroundStyle : 'scripts/english-style/' + stage + '.png']
  if (character) referenced_image_paths.push('apps/frontend/public/yukai/emotions/neutral.png')
  const prompt = [
    `Create one square, full-bleed educational illustration for a beginner. Vocabulary target "${word}" means "${sense}".`,
    'Match reference 1 for style only. Intimate slice-of-life anime, soft directional light, warm wood, teal textiles, leafy plants, delicate coloured outlines, painterly depth. Follow the requested scene for subject, setting and time of day.',
    useBackground ? 'Do not copy the reference setting, market, stalls or fruit. Borrow only the painterly anime technique, soft lighting and atmosphere.' : '',
    'Scene: ' + row[stage],
    stage === 'direct' ? 'Close-up in a lived-in setting. Show the whole object occupying 70% of the frame, tactile surface, subdued background, no faces.'
      : 'Show a candid action with one clear focal point. Keep its defining visual cue unobstructed.',
    character ? 'Use reference 2 as the exact character model sheet. Preserve face proportions, half-lidded amber eyes, long layered coral-rose hair with winglike flyaways and bent triangular ahoge, two tall faceted ivory horns with dark tips, navy hooded robe, white crossed lapels and red and gold tassels. Keep horns in frame. Match her fine hand-inked linework.' : '',
    'Richly detailed Japanese anime illustration, delicate varied linework, layered shadows, luminous rim lighting and tactile materials. Strong readable silhouette at 128 pixels. Keep the background softly defocused and lighting appropriate to the scene.',
    'Exclude ' + avoid + '. No competing focal points, written text, lettering, logos, numbers, UI, captions, arrows, watermarks or split panels.',
  ].filter(Boolean).join(' ')
  return { id: slug + '/' + stage, word, sense, stage, prompt, referenced_image_paths }
}

// Валидируем весь словарь до первого задания, чтобы ошибка в конце не запустила неполную очередь.
export function buildJobs(entries) {
  if (!Array.isArray(entries)) throw new TypeError('Словарь должен быть массивом')
  const ids = new Set()
  const meanings = new Set()
  const jobs = []
  for (const [index, row] of entries.entries()) {
    const fail = reason => { throw new Error(`Запись ${index + 1} — ${reason}`) }
    if (!row || typeof row !== 'object' || Array.isArray(row)) fail('ожидается объект')
    const { word, sense, id } = row
    if (typeof word !== 'string' || !/^[a-z]+(?:[ -][a-z]+)*$/.test(word)) fail('некорректное поле word')

    // Каталог один на значение слова. Два значения одного слова различаем по явным id.
    const slug = id === undefined ? word.replaceAll(' ', '_') : id
    if (typeof slug !== 'string' || slug.length > 100 || !/^[a-z0-9]+(?:[_-][a-z0-9]+)*$/.test(slug) || windowsDevice.test(slug)) {
      fail('недопустимое имя каталога id')
    }
    if (ids.has(slug)) fail('повторяется id ' + slug)
    ids.add(slug)
    for (const key of ['sense', 'avoid', 'text', ...stages]) {
      if (key !== 'sense' && row[key] === undefined) continue
      if (typeof row[key] !== 'string' || !row[key].trim()) fail(`поле ${key} должно содержать текст`)
    }
    const meaning = word + ':' + sense.toLowerCase().trim().replace(/\s+/g, ' ')
    if (meanings.has(meaning)) fail('повторяется значение ' + meaning)
    meanings.add(meaning)

    const art = artDirection(row, fail)
    if (art) for (const stage of stages) {
      if (art[stage]) jobs.push(buildJob(art, slug, stage))
    }
  }
  return jobs
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const entries = readCourse(process.argv[2])
    const jobs = buildJobs(entries)
    for (const job of jobs) console.log(JSON.stringify(job))
    console.error(entries.length + ' words, ' + jobs.length + ' prompts, ' + jobs.reduce((sum, j) => sum + j.prompt.length, 0) + ' prompt characters')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
