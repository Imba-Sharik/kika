// npm run english:cefr [-- --source-dir .english-images/cefr --check]
// Разметка выполняется при подготовке курса. Приложению не нужны сеть и исходные корпуса.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { path7za } from '7zip-bin'

const { values } = parseArgs({ options: { 'source-dir': { type: 'string' }, check: { type: 'boolean' } } })
const local = values['source-dir']
const olp = 'https://raw.githubusercontent.com/openlanguageprofiles/olp-en-cefrj/d4e45b75b38f27b30dfc5c44d8c571aec7e7092f/'
const tubelex = 'https://raw.githubusercontent.com/naist-nlp/tubelex/7cb5fb36add76b83a266d1967536e1a1d3faa513/'
const root = new URL('../../../apps/frontend/', import.meta.url)
const here = file => new URL(file, import.meta.url)
const cefr = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2']

async function source(file, url, hash) {
  let body
  if (local) body = await readFile(resolve(local, file))
  else {
    const response = await fetch(url, { signal: AbortSignal.timeout(60000) })
    assert(response.ok, url + ' HTTP ' + response.status)
    body = Buffer.from(await response.arrayBuffer())
  }
  assert.equal(createHash('sha256').update(body).digest('hex'), hash, file + ' changed. Review before updating.')
  return body
}

const [basic, advanced, spoken, compressed, license] = await Promise.all([
  source('cefrj.csv', olp + 'cefrj-vocabulary-profile-1.5.csv', 'b0dd3c635f1c9a4fdf1490c7e5b7c48e8bbe55b652ad0c9860a95f98e10ae498'),
  source('advanced.csv', olp + 'octanove-vocabulary-profile-c1c2-1.0.csv', '18c33a407f2f89f7b8de9671c6d45fe3ea0bce45e7d2d7dcaab48d73e0f7b380'),
  source('spoken.csv', 'https://lingevo.com/resources/oanc/oanc_wordfreq_spoken.csv', 'ea3120b1c3f8b795a3c8652b025a9987357df8b0c5e073282b6d4d72e1e62860'),
  source('tubelex.tsv.xz', tubelex + 'frequencies/tubelex-en.tsv.xz', '274af30d327a360e66739ccb7a1715ce4f626c3edb554308c5478d59072461f1'),
  source('tubelex.license', tubelex + 'LICENSE', '51b9e39825bbf19e4bb777bf11a7520a3935ff859c4d0ee724dfe9ddb26a961f'),
])
const lines = input => input.toString().trim().split(/\r?\n/)
const cards = (await Promise.all(['first100', 'starter', 'course/1', 'course/2', 'course/3'].map(async file =>
  JSON.parse(await readFile(new URL('src/features/english/' + file + '.json', root), 'utf8'))
))).flat()
const words = new Set(cards.map(c => c.word))
assert.equal(words.size, cards.length, 'Duplicate course word')

// В обеих проверенных CSV кавычки и запятые внутри полей встречаются только после CEFR.
const dictionary = new Map()
for (const [csv, source] of [[basic, 'CEFR-J'], [advanced, 'Octanove']]) {
  for (const row of lines(csv).slice(1)) {
    const [head, pos, level] = row.split(',')
    assert(cefr.includes(level), row)
    for (const variant of head.toLowerCase().split('/')) {
      const key = variant.trim()
      const entries = dictionary.get(key) ?? []
      entries.push({ source, level, pos })
      dictionary.set(key, entries)
    }
  }
}

const selection = new Map()
for (const file of ['parts.tsv', 'forms-a.tsv', 'forms-b.tsv', 'senses.tsv']) {
  for (const line of lines(await readFile(here(file)))) {
    const fields = line.split('\t')
    const [word, lemma, pos] = fields.length === 2 ? [fields[0], ...fields] : fields
    assert(fields.length === (file === 'parts.tsv' ? 2 : 3) && words.has(word) && !selection.has(word), file + ': ' + line)
    selection.set(word, { lemma, pos })
  }
}

function classify(word) {
  const { lemma = word, pos } = selection.get(word) ?? {}
  if (lemma === '-') {
    assert(cefr.includes(pos), word)
    return { level: pos, source: 'Yukai', lemma: '', pos: '' }
  }
  const matches = dictionary.get(lemma)?.filter(entry => !pos || entry.pos === pos)
  assert(matches?.length, 'Missing lemma or part of speech: ' + word + ', ' + lemma + ', ' + pos)
  // Для многозначных слов POS выбирается вручную по предложению. В пределах
  // одной части речи берём первое появление значения на шкале сложности.
  if (!pos) assert.equal(new Set(matches.map(m => m.level)).size, 1, 'Check sense: ' + word)
  const first = matches.sort((a,b) => cefr.indexOf(a.level) - cefr.indexOf(b.level))[0]
  const parts = new Set(matches.map(m => m.pos))
  return { level: first.level, source: first.source, lemma, pos: pos || (parts.size === 1 ? first.pos : '') }
}

// Частоты именно словоформ, на миллион токенов в каждом корпусе.
const speech = new Map()
for (const row of lines(spoken).slice(1)) {
  const [word, , rate] = row.split(',')
  if (words.has(word)) speech.set(word, Number(rate))
}
const subtitles = new Map()
let total = 0
const uncompressed = execFileSync(path7za, ['x', '-si', '-so', '-txz'], {
  input: compressed, maxBuffer: 40 * 1024 * 1024, windowsHide: true,
})
for (const line of lines(uncompressed).slice(1)) {
  const [word, count] = line.split('\t', 2)
  if (word === '[TOTAL]') total = Number(count)
  if (words.has(word)) subtitles.set(word, Number(count))
}
assert(total > 0)
const rows = cards.map(({ word, translation }) => {
  const oanc = speech.get(word)
  const tube = subtitles.get(word) * 1e6 / total
  assert(tube > 0 && (oanc === undefined || oanc > 0), 'Missing spoken frequency: ' + word)
  // Разговоры важнее видео. Отсутствие в пороговом списке OANC не равно нулю.
  const score = oanc === undefined ? tube : oanc * 0.7 + tube * 0.3
  return { word, translation, ...classify(word), oanc, tube, score }
}).sort((a, b) => cefr.indexOf(a.level) - cefr.indexOf(b.level) || b.score - a.score || a.word.localeCompare(b.word, 'en'))

const levels = Object.fromEntries(cefr.map(level => [level, rows.filter(r => r.level === level).map(r => r.word)]))
const profile = {
  notice: '/english/cefr-NOTICE.txt', license: 'CC BY-SA 4.0', levels,
  estimated: rows.filter(r => r.source === 'Yukai').map(r => r.word),
}
const audit = ['word\ttranslation\tCEFR\tsource\tlemma\tpos\tOANC_per_million\tTUBELEX_per_million\tpriority']
for (const r of rows) {
  const fields = [r.word, r.translation, r.level, r.source, r.lemma, r.pos, r.oanc ?? '', r.tube.toFixed(4), r.score.toFixed(4)]
  assert(!fields.some(v => /[\r\n\t]/.test(String(v))), r.word)
  audit.push(fields.join('\t'))
}
const notice = await readFile(here('NOTICE.txt'), 'utf8')
const files = [
  [new URL('public/english/cefr.json', root), JSON.stringify(profile, null, 2) + '\n'],
  [new URL('public/english/cefr-NOTICE.txt', root), notice.trimEnd() + '\n\n' + license.toString()],
  [here('course.tsv'), audit.join('\n') + '\n'],
]
for (const [file, contents] of files) {
  if (values.check) assert((await readFile(file, 'utf8')).replaceAll('\r\n','\n') === contents.replaceAll('\r\n','\n'), 'Out of date: ' + file.pathname)
  else await writeFile(file, contents)
}
console.log('Course:', rows.length, 'OANC:', speech.size, 'TUBELEX:', subtitles.size, 'Estimated:', profile.estimated.length)
console.log(Object.fromEntries(cefr.map(c => [c, levels[c].length])))
