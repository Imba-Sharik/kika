'use client'

import { useEffect, useRef, useState } from 'react'
import { Check, Clock3 } from 'lucide-react'
import { useTranslations } from 'next-intl'
import type { WordAction } from './adaptive'
import { isEstimated, wordCefr } from './course/levels'
import { statusOf, type EnglishItem, type EnglishStatus } from './english-md'
import { englishImageProps } from '../english-images/imageSource'
import { useEnglishImage } from '../english-images/useEnglishImage'

const STATUS_META: Record<EnglishStatus, { color: string; bg: string }> = {
  new: { color: '#e5e7eb', bg: 'rgba(17,24,39,0.88)' },
  learning: { color: '#fcd34d', bg: 'rgba(54,35,6,0.9)' },
  known: { color: '#86efac', bg: 'rgba(6,51,31,0.9)' },
}

type WordControls = {
  onAction: (action: WordAction) => void
  disabled?: boolean
}

// В словаре передаём конкретное слово. В чате действуем над текущим заданием,
// не раскрывая английский ответ в обратном режиме.
export function WordActions({ item, onAction, disabled }: WordControls & { item?: EnglishItem }) {
  const t = useTranslations('english.adaptive')
  const known = item && statusOf(item) === 'known'
  const queued = item?.reviewRequested
  const label = (text: string) => item ? text + ' · ' + item.word : text
  const button = 'flex min-w-0 flex-1 items-center justify-center gap-1 rounded-md px-1 py-1.5 enabled:hover:bg-white/10 disabled:opacity-50'
  return (
    <div className={item
      ? 'mt-auto flex gap-0.5 border-t border-white/10 p-0.5 text-[10px]'
      : 'flex min-w-0 flex-1 gap-1 text-[11px]'}>
      {!known && (
        <button type="button" disabled={disabled} onClick={() => onAction('known')}
          title={label(t('known'))} aria-label={label(t('known'))}
          className={button + ' bg-emerald-400/10 text-emerald-300'}>
          <Check size={13} className="shrink-0" />
          {!item && t('known')}
        </button>
      )}
      <button type="button" disabled={disabled || queued} onClick={() => onAction('review')}
        title={label(t(queued ? 'queued' : 'reviewHelp'))} aria-label={label(t(queued ? 'queued' : 'review'))}
        className={button + (queued ? ' bg-amber-400/15 text-amber-300 disabled:opacity-100' : ' bg-white/5 text-zinc-200')}>
        <Clock3 size={13} className="shrink-0" />
        {(!item || known) && t('review')}
      </button>
    </div>
  )
}

type CardProps = {
  onWordStatus?: (word: string, action: WordAction) => void
  disabled?: boolean
  item: EnglishItem
  // Локализованные label'ы статусов передаются от EnglishPanel
  statusLabels: Record<EnglishStatus, string>
}

export function EnglishCard({ item, statusLabels, onWordStatus, disabled }: CardProps) {
  const { word, ts } = item
  const cefr = wordCefr(word)
  const status = statusOf(item)
  const meta = STATUS_META[status]
  const label = statusLabels[status]
  const { url: imgUrl, text } = useEnglishImage(`${word}|direct`)
  const date = new Date(ts).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })
  return (
    <div className="flex flex-col"
      style={{
        borderRadius: 6,
        overflow: 'hidden',
        background: 'rgba(255,255,255,0.03)',
        border: '1px solid rgba(255,255,255,0.06)',
        position: 'relative',
      }}
      title={`${item.correct}✓  ${item.wrong}✗  serie: ${item.streak}`}
    >
      <div
        style={{
          position: 'absolute',
          top: 4,
          right: 4,
          background: meta.bg,
          color: meta.color,
          padding: '2px 6px',
          borderRadius: 10,
          fontSize: 9,
          fontWeight: 600,
          zIndex: 2,
        }}
      >
        {label}
      </div>
      <div style={{ aspectRatio: '1 / 1', background: '#111', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        {imgUrl ? (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img {...englishImageProps(imgUrl)} alt={word} style={{ width: '100%', height: '100%', objectFit: 'cover' }} loading="lazy" />
        ) : (
          <span style={{ color: '#999', fontSize: 11, padding: 6 }}>{text || '…'}</span>
        )}
      </div>
      <div style={{ padding: '4px 6px' }}>
        <div className="flex flex-wrap items-center justify-between gap-x-1 gap-y-0.5 text-[11px] font-semibold text-gray-100">
          <span className="wrap-anywhere">{word}</span>
          {cefr && (
            <span className="shrink-0 rounded bg-sky-400/15 px-1 text-[10px] text-sky-200"
              title={'CEFR · ' + cefr}>{isEstimated(word) && '≈'}{cefr}</span>
          )}
        </div>
        {item.translation && (
          <div style={{ color: '#9ca3af', fontSize: 9, fontStyle: 'italic', lineHeight: 1.2 }}>
            {item.translation}
          </div>
        )}
        <div style={{ color: '#6b7280', fontSize: 9, display: 'flex', gap: 6, marginTop: 2 }}>
          <span>{date}</span>
          {(item.correct > 0 || item.wrong > 0 || !!item.assisted) && (
            <span>
              {!!item.assisted && <span>💡{item.assisted} </span>}
              <span style={{ color: '#22c55e' }}>{item.correct}✓</span>
              {' '}
              <span style={{ color: '#ef4444' }}>{item.wrong}✗</span>
            </span>
          )}
        </div>
      </div>
      {onWordStatus && <WordActions item={item} onAction={action => onWordStatus(word, action)} disabled={disabled} />}
    </div>
  )
}

export function EnglishHistoryGrid({ items, ...cardProps }: Omit<CardProps, 'item'> & { items: EnglishItem[] }) {
  const [limit, setLimit] = useState(12)
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!end.current || limit >= items.length) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) setLimit(n => n + 12)
    })
    observer.observe(end.current)
    return () => observer.disconnect()
  }, [limit, items.length])
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(100px, 1fr))', gap: 6 }}>
      {items.slice(0, limit).map((it) => (
        <EnglishCard key={it.word} item={it} {...cardProps} />
      ))}
      {limit < items.length && <div ref={end} style={{ gridColumn: '1 / -1', height: 1 }} />}
    </div>
  )
}
