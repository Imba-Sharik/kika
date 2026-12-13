// Формируем отдельный список словоформ без клиентских зависимостей.
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'

const revision = '5e9902468ab09802474884c3df00d77463e5cb24'
const source = 'https://raw.githubusercontent.com/hackerb9/gwordlist/' + revision + '/frequency-alpha-alldicts.txt'
const length = 524288
const digest = 'c4d8edef14a1a768faa4f14da6d1340d4392813420be07ad24e6e268dc9b51d4'
const limit = 3000

async function download() {
  const response = await fetch(source, { headers: { Range: 'bytes=0-' + (length - 1) } })
  if (!response.ok) throw new Error('HTTP ' + response.status + ' ' + source)
  return Buffer.from(await response.arrayBuffer())
}

const input = process.argv[2] ? await readFile(process.argv[2]) : await download()
const bytes = input.subarray(0, length)
if (createHash('sha256').update(bytes).digest('hex') !== digest) {
  throw new Error('Не совпадает контрольная сумма исходных данных')
}

// У источника есть имена и сокращения. Сохраняем явно выбранные заглавные формы.
const allowedCapitalized = new Set((
  'I Yes Oh Ah English State Act United National University Committee Department Table Board County President ' +
  'South Figure Society International North Commission Federal West Church Association Secretary Street Bank Press ' +
  'Union River Council Lord King College Sir East Division Center Journal Library Army Director Western Chairman Code ' +
  'Institute Senate Minister Island Engineering Southern Lake Executive Senator Professor Hall Park Northern Miss ' +
  'Assembly Agriculture Commerce Constitution Hill Assistant Governor Eastern Royal Railway Foundation Vice Supreme ' +
  'Valley Convention Grand Kingdom Commissioner Captain Editor Finance Republic Club Moreover Bay Parliament Queen Museum ' +
  'January February March April May June July August September October November December ' +
  'Monday Tuesday Wednesday Thursday Friday Saturday Sunday Beach Cook Castle Internet Christmas'
).split(' '))
const excluded = new Set((
  'de e et al co ed re la y ad en le ye du op se di non thy pre sub des der ing min com con tho von eds viz les del ' +
  'sex sexual murder kill killed hell'
).split(' '))

const words = new Set()
for (const line of bytes.toString('utf8').split('\n').slice(1, -1)) {
  const token = line.trim().split(/\s+/)[1]
  if (!/^[a-z]+$/.test(token) && !allowedCapitalized.has(token)) continue
  const word = token.toLowerCase()
  if ((word.length === 1 && word !== 'a' && word !== 'i') || excluded.has(word)) continue
  words.add(word)
  if (words.size === limit) break
}
if (words.size !== limit) throw new Error('Недостаточно слов в исходных данных')
await writeFile(new URL('./ranks.json', import.meta.url), JSON.stringify([...words], null, 2) + '\n')
console.log('Сохранено слов в ranks.json — ' + words.size)
