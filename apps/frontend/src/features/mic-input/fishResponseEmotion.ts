import { parseEmotionSegments, type Emotion } from '@/shared/yukai/persona'

export function fishResponseEmotion(text: string): Emotion {
  const segment = parseEmotionSegments(text).at(-1)
  if (!segment) return 'neutral'
  if (segment.emotion !== 'neutral') return segment.emotion

  // Fish может прислать обычный транскрипт без эмоциональных тегов.
  const sentence = segment.text.split(/(?<=[.!?…])\s+/u).filter(Boolean).at(-1) ?? ''
  if (/(?:как здорово|поздравляю|отлично|great news|congratulations|hooray|(?<!\p{L})ура(?!\p{L}))/iu.test(sentence)) return 'happy'
  if (/(?:ничего себе|вот это да|wow\b|no way|(?<!\p{L})ого(?!\p{L}))/iu.test(sentence)) return 'surprised'
  if (/(?:мне жаль|очень грустно|сочувствую|i(?:’|')m sorry|my condolences)/iu.test(sentence)) return 'sad'
  if (/[?][»”"']?$/u.test(sentence)) return 'thinking'
  if (/[!][»”"']?$/u.test(sentence)) return 'excited'
  return 'neutral'
}
