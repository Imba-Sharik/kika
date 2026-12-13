import profile from '../../../../public/english/cefr.json' with { type: 'json' }

// Порядок слов внутри каждой группы задан частотой разговорной речи.
// Таблица воспроизводится командой npm run english:cefr. Источники в /english/cefr-NOTICE.txt.
export const cefrBands = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'] as const
export type Cefr = typeof cefrBands[number]
const bands = new Map<string, Cefr>()
for (const label of cefrBands) {
  for (const word of profile.levels[label]) bands.set(word, label)
}
const estimates = new Set(profile.estimated)

export function wordCefr(word: string) {
  return bands.get(word.toLowerCase())
}

export function isEstimated(word: string) {
  return estimates.has(word.toLowerCase())
}

export function wordLevel(word: string) {
  const band = wordCefr(word)
  return band ? cefrBands.indexOf(band) + 1 : undefined
}

// Служебные части слов и архаизмы встречаются в субтитрах, но не подходят
// для начала разговорной практики. Они остаются в конце своей группы.
const specialized = new Set(['thou', 'thee', 'hath', 'supra', 'herein', 'tion', 'inter', 'mid'])
export const spokenOrder = cefrBands.flatMap(band => {
  const words = profile.levels[band]
  return [...words.filter(w => !specialized.has(w)), ...words.filter(w => specialized.has(w))]
})

// Опорные слова для короткого теста. В «Картинках» доступны только слова
// с иллюстрациями. При исчерпании выбор продолжается по общей очереди.
export const placementWords: readonly (readonly string[])[] = [
  ['time', 'water', 'book', 'phone', 'dog', 'sleep', 'sun', 'family', 'happy', 'door'],
  ['need', 'drive', 'check', 'whole', 'market', 'repair', 'accident', 'empty', 'forest', 'entrance'],
  ['support', 'season', 'huge', 'guilty', 'waste', 'judge', 'pain', 'balance', 'protect', 'equipment'],
  ['savings', 'contract', 'employee', 'cable', 'penalty', 'route', 'spread', 'rural', 'client', 'worship'],
  ['isolated', 'vertical', 'contractor', 'grounds', 'mechanism', 'magnetic', 'carrier', 'provisions', 'specimen'],
  ['integration', 'equilibrium', 'correlation', 'proposition', 'wholly', 'regulatory', 'counsel', 'induced', 'secured', 'ore'],
]
