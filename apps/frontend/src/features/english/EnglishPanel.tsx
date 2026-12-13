'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  ArrowDown, ArrowUp, BookOpen, ChevronDown, ChevronUp, Gauge, Headphones, ImageIcon,
  Languages, Lightbulb, MessagesSquare, MessageCircle, PencilLine, SkipForward, Sparkles, Square, X,
} from 'lucide-react'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/shared/ui/dropdown-menu'
import { cefrLabel, maxLevel, placementSize, type PracticeAction, type WordAction } from './adaptive'
import { modes, type Mode } from './lesson'
import { EnglishHistoryGrid, WordActions } from './EnglishCard'
import { EnglishLessonChat, type LessonChatProps } from './EnglishLessonChat'
import { ProgressBar } from './ProgressBar'
import { statusOf, type EnglishItem, type EnglishStatus, type ProgressEntry } from './english-md'

export type AdaptiveControls = {
  level: number
  placement: number | null
  hasWord: boolean
  onAction: (action: PracticeAction) => void
}

type VocabularyProps = {
  items: EnglishItem[]
  progress: ProgressEntry[]
  onWordStatus?: (word: string, action: WordAction) => void
}

type Props = VocabularyProps & LessonChatProps & {
  adaptive?: AdaptiveControls
  active: boolean
  mode?: Mode
  onLesson: (mode: Mode) => void
  onHint?: () => void
  onFinish?: () => void
  onClose: () => void
}

const modeIcons = {
  ask: Languages, pictures: ImageIcon, dialogue: MessagesSquare,
  listening: Headphones, grammar: PencilLine, auto: Sparkles,
}
const noDragStyle = { WebkitAppRegion: 'no-drag' } as React.CSSProperties
const tabClass = 'flex items-center gap-1.5 rounded-md px-2 py-1.5 text-zinc-300 hover:bg-white/5 aria-pressed:bg-amber-400/15 aria-pressed:text-amber-200'
const actionClass = 'flex min-w-0 items-center gap-1 rounded-md px-1.5 py-1 hover:bg-white/10 disabled:opacity-50'

function LessonControls({ adaptive, disabled }: { adaptive: AdaptiveControls; disabled?: boolean }) {
  const t = useTranslations('english.adaptive')
  const { placement, level, hasWord, onAction } = adaptive
  const testing = placement !== null
  const itemClass = 'cursor-pointer text-xs focus:bg-white/10 focus:text-white'
  return (
    <div className="flex shrink-0 items-center gap-1 border-t border-white/10 px-1.5 py-1 text-[11px]">
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <button type="button" disabled={disabled} className={actionClass + ' shrink-0 text-amber-200'}>
            <span aria-live="polite" className="tabular-nums">
              {testing ? t('test') + ' ' + placement + '/' + placementSize : t('level', { level: cefrLabel(level) })}
            </span>
            <ChevronUp size={13} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" data-interactive="true" style={noDragStyle}
          className="border-white/15 bg-zinc-900 text-zinc-100">
          <DropdownMenuItem disabled={disabled || level >= maxLevel} className={itemClass} onSelect={() => onAction('harder')}>
            <ArrowUp />{t('harder')}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={disabled || level <= 1} className={itemClass} onSelect={() => onAction('easier')}>
            <ArrowDown />{t('easier')}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={disabled} className={itemClass} onSelect={() => onAction(testing ? 'skip' : 'start')}>
            {testing ? <SkipForward /> : <Gauge />}{t(testing ? 'skip' : 'start')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {testing && (
        <button type="button" disabled={disabled} title={t('skip')} aria-label={t('skip')}
          className={actionClass + ' shrink-0 text-zinc-300'} onClick={() => onAction('skip')}>
          <SkipForward size={14} />
        </button>
      )}
      {hasWord && <WordActions onAction={onAction} disabled={disabled} />}
    </div>
  )
}

export function EnglishPanel({
  items, progress, active, mode, onClose, onLesson, onHint, onFinish, adaptive, onWordStatus, ...chat
}: Props) {
  const t = useTranslations()
  const [vocabulary, setVocabulary] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const welcome = !active && !chat.messages.length && !chat.streaming && !chat.loading && !chat.error
  const canToggle = !welcome && (!active || !!mode)
  const showModes = !canToggle || expanded

  return (
    <section data-interactive="true" aria-label={t('plugin.english.name')}
      style={{ ...noDragStyle, fontFamily: 'system-ui, sans-serif' }}
      className="absolute inset-y-1 right-1 left-[204px] z-[3] flex flex-col overflow-hidden rounded-lg border border-white/10 bg-zinc-950/95 text-xs text-white [&_button]:cursor-pointer">
      <header className="flex shrink-0 items-center gap-1 border-b border-white/10 p-1.5 text-[11px] font-medium">
        <span className="mx-1 font-semibold text-amber-400">English</span>
        <button type="button" aria-pressed={!vocabulary} className={tabClass} onClick={() => setVocabulary(false)}>
          <MessageCircle size={13} />{t('english.chat')}
        </button>
        <button type="button" aria-pressed={vocabulary} className={tabClass} onClick={() => setVocabulary(true)}>
          <BookOpen size={13} />{t('english.vocabulary')}
          <span className="text-[10px] tabular-nums opacity-80">{items.length}</span>
        </button>
        <button type="button" onClick={onClose} title={t('common.close')} aria-label={t('common.close')}
          className="ml-auto rounded-full bg-white/5 p-1.5 text-zinc-300 hover:bg-white/15">
          <X size={13} />
        </button>
      </header>

      {vocabulary ? (
        <Vocabulary items={items} progress={progress} onWordStatus={onWordStatus} loading={chat.loading} />
      ) : (
        <>
          {!welcome && (
            <div className="flex shrink-0 items-center gap-0.5 border-b border-white/10 px-1.5 py-1 text-[11px] text-zinc-200">
              {canToggle ? (
                <button type="button" className={actionClass + ' mr-auto text-amber-300'} aria-expanded={showModes}
                  onClick={() => setExpanded(!expanded)}>
                  {active && mode ? t('english.modes.' + mode) : t('english.start')}
                  <ChevronDown size={13} className={expanded ? 'rotate-180' : ''} />
                </button>
              ) : (
                <span className="mr-auto px-1.5 text-amber-300">{t('english.choose')}</span>
              )}
              {active && onHint && (
                <button type="button" className={actionClass} onClick={onHint} disabled={chat.loading}>
                  <Lightbulb size={13} className="shrink-0 text-amber-300" />{t('english.hint')}
                </button>
              )}
              {active && onFinish && (
                <button type="button" className={actionClass} onClick={onFinish}>
                  <Square size={10} className="shrink-0 fill-current text-rose-300" />{t('english.finish')}
                </button>
              )}
            </div>
          )}
          {welcome && (
            <div className="px-4 pt-5 pb-2">
              <h2 className="mb-2 text-[15px] font-semibold">{t('english.choose')}</h2>
              <p className="leading-relaxed text-zinc-300">{t('english.intro')}</p>
            </div>
          )}
          {showModes && (
            <div className={'grid shrink-0 grid-cols-3 gap-1.5 ' + (welcome ? 'px-4 py-2' : 'border-b border-white/10 p-2')}>
              {modes.map(option => {
                const Icon = modeIcons[option]
                return (
                  <button key={option} type="button" aria-pressed={active && option === mode}
                    onClick={() => {
                      setExpanded(false)
                      onLesson(option)
                    }}
                    className={'flex items-center justify-center gap-1 rounded-md border border-white/10 bg-white/5 px-1 text-[11px] hover:border-amber-300/60 hover:text-amber-200 aria-pressed:border-amber-300/50 aria-pressed:text-amber-200 ' +
                      (welcome ? 'flex-col py-2.5' : 'py-1.5')}>
                    {welcome && <Icon className="text-amber-300" size={16} />}
                    {t('english.modes.' + option)}
                  </button>
                )
              })}
            </div>
          )}
          {adaptive && (!active || !mode) && (
            <button type="button" className="mx-auto flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1.5 text-[11px] text-amber-200 hover:bg-white/10 disabled:opacity-50"
              disabled={chat.loading} onClick={() => adaptive.onAction('start')}>
              <Gauge size={14} />{t('english.adaptive.start')}
            </button>
          )}
          {welcome ? (
            <div className="mt-auto px-4 py-4 text-[11px] leading-relaxed text-zinc-400">{t('english.bottom.hint')}</div>
          ) : (
            <EnglishLessonChat {...chat} />
          )}
          {adaptive && active && (mode === 'ask' || mode === 'pictures') && (
            <LessonControls adaptive={adaptive} disabled={chat.loading} />
          )}
        </>
      )}
    </section>
  )
}

function Vocabulary({ items, progress, onWordStatus, loading }: VocabularyProps & { loading?: boolean }) {
  const t = useTranslations()
  const [filter, setFilter] = useState<'all' | EnglishStatus>('all')
  const counts = { all: items.length, new: 0, learning: 0, known: 0 }
  for (const item of items) counts[statusOf(item)]++
  const filtered = filter === 'all' ? items : items.filter(item => statusOf(item) === filter)
  const labels = {
    new: t('english.tab.new'),
    learning: t('english.tab.learning'),
    known: t('english.tab.known'),
  }
  return (
    <>
      {!!items.length && (
        <div className="flex shrink-0 flex-wrap gap-1 border-b border-white/10 p-2">
          {(['all', 'new', 'learning', 'known'] as const).map(tab => (
            <button key={tab} type="button" onClick={() => setFilter(tab)} aria-pressed={filter === tab}
              className="rounded-full border border-white/10 px-2 py-1 text-[10px] text-zinc-300 aria-pressed:border-pink-400/50 aria-pressed:bg-pink-500/15 aria-pressed:text-amber-300">
              {tab === 'all' ? t('english.tab.all') : labels[tab]} <span className="opacity-75">{counts[tab]}</span>
            </button>
          ))}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto p-2 [scrollbar-width:thin]">
        {filtered.length ? (
          <EnglishHistoryGrid key={filter} items={filtered} statusLabels={labels}
            onWordStatus={onWordStatus} disabled={loading} />
        ) : (
          <p className="p-4 text-center leading-relaxed text-zinc-400">{items.length ? t('common.empty') : t('english.empty.hint')}</p>
        )}
      </div>
      {progress.length > 0 && <ProgressBar entries={progress} />}
    </>
  )
}
