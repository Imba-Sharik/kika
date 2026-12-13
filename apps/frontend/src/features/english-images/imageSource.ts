type Variants = { context?: string; direct?: string }
type Manifest = { version: number; words: Record<string, Variants> }
type Entry = { word: string; id?: string; sense: string; text?: string; visual?: string }

export function textClues(entries: readonly Entry[]) {
  const clues = new Map<string, string>()
  for (const entry of entries) {
    if (entry.text || entry.visual === 'text') {
      clues.set(entry.id ?? entry.word, entry.text || entry.sense)
    }
  }
  return clues
}

export type ImageSource = {
  word: string
  url?: string
  text?: string
  author?: string
  authorUrl?: string
}

// В манифесте остаются локальные пути. Внешние фотографии загружает свой прокси.
export function englishImageProps(url: string, cdn = process.env.NEXT_PUBLIC_ENGLISH_CDN_URL) {
  if (!cdn?.trim() || !url.startsWith('/english/')) return { src: url }

  let base: URL
  try {
    base = new URL(cdn.trim())
  } catch {
    return { src: url }
  }
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
    return { src: url }
  }

  const src = base.origin + base.pathname.replace(/\/+$/, '') + url
  return {
    src,
    onError({ currentTarget }: { currentTarget: HTMLImageElement }) {
      // Повторная ошибка уже у локального файла не должна запустить цикл загрузок.
      if (currentTarget.getAttribute('src') === src) currentTarget.setAttribute('src', url)
    },
  }
}

// Ключ — слово, словосочетание или идентификатор конкретного значения.
// В манифест попадают только готовые файлы, в том числе при частичной генерации.
export function resolveImageSource(query: string, manifest: Manifest, clues: ReadonlyMap<string, string>): ImageSource {
  const [word, stage] = query.toLowerCase().split('|').map(part => part.trim().replace(/\s+/g, ' '))
  const text = clues.get(word)
  if (text) return { word, text }
  if (manifest.version === 1 && Object.hasOwn(manifest.words, word)) {
    const { context, direct } = manifest.words[word]
    const url = stage === 'direct' ? direct || context : context || direct
    if (url) return { word, url }
  }
  return { word }
}
