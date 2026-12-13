import first100 from '../first100.json' with { type: 'json' }
import starter from '../starter.json' with { type: 'json' }
import first from './1.json' with { type: 'json' }
import second from './2.json' with { type: 'json' }
import third from './3.json' with { type: 'json' }
import manifest from '../../../../public/english/manifest.json' with { type: 'json' }
import { spokenOrder, wordLevel } from './levels.ts'
export { placementWords } from './levels.ts'

type Card = {
  word: string
  question: string
  translation: string
  sense?: string
}

const course: Card[] = [...first100, ...starter, ...first, ...second, ...third]
const cards = new Map(course.map(card => [card.word, card]))
export const levelOf = (word: string) => wordLevel(word) ?? 1
export function lessonCard(word: string) {
  const card = cards.get(word)
  if (!card) return
  return { word, translation: card.translation, question: card.question, picture: Object.hasOwn(manifest.words, word) }
}
export const sentenceClues = new Map<string, string>()
export const curriculum: { word: string }[] = []
export const pictures: { word: string }[] = []
for (const word of spokenOrder) {
  const card = cards.get(word)
  if (!card) continue
  curriculum.push({ word })
  if (Object.hasOwn(manifest.words, word)) pictures.push({ word })
  else sentenceClues.set(word, card.question)
}

// В промпт попадают только вопросы к текущей десятке и словам на повторение.
export function cardInstructions(targets: Set<string>) {
  const lines: string[] = []
  for (const word of targets) {
    const card = cards.get(word)
    if (!card) continue
    const hint = sentenceClues.has(word) ? 'sentence only' : 'picture'
    const sense = card.sense || card.translation
    lines.push(`- ${word} (${sense}, ${hint}): ${card.question}`)
  }
  if (!lines.length) return []
  return [
    'Use the meaning given by the example. Translate into the learner’s language. Respect custom course meanings. In ASK keep clues for requests. In pictures mode say the English target before its image and ask for the meaning in the learner’s native language. Context can clarify an ambiguous sense. Never request an image for sentence-only cards, use the gap instead. Give a verbal clue after a picture.',
    ...lines,
  ]
}
