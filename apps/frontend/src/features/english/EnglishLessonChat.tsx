'use client'

import { ArrowDown } from 'lucide-react'
import { useTranslations } from 'next-intl'
import { memo, useLayoutEffect, useRef, useState } from 'react'
import { EnglishImages } from '@/features/english-images/EnglishImages'
import type { ChatEntry } from '@/features/plugin-system/types'
import { stripMediaTags } from '@/shared/yukai/persona'
import { isNetworkError } from '@/shared/api/networkError'

export type LessonChatProps = {
  messages: readonly ChatEntry[]
  streaming: string
  loading?: boolean
  error?: string | null
}

function visibleReply(raw: string) {
  return stripMediaTags(raw
    .replace(/\[(APPEND|WRITE):[^\]]*\][\s\S]*?(?:\[\/\1\]|$)/gi, '')
    .replace(/\[\w+\]|\[[^\]]*$/g, ''))
}

const MessageRow = memo(function MessageRow({ role, content, localOnly }: ChatEntry) {
  const t = useTranslations()
  if (role !== 'user' && role !== 'assistant') return null

  const assistant = role === 'assistant'
  const raw = typeof content === 'string' ? content : content
    .map(part => part.type === 'text' ? part.text : '').join(' ')
  // Во время стрима скрываем и незаконченные служебные теги, иначе виден ответ.
  const text = assistant ? visibleReply(raw) : raw
  const hasImage = assistant && !localOnly && /\[img:\s*[^\]]+\]/i.test(raw)
  if (!text && !hasImage && typeof content === 'string') return null
  // Выделяем только уже произнесённое слово. В обратном режиме ответ
  // присутствует в метке для словаря, но его нельзя показывать ученику.
  const assignment = assistant ? raw.match(/\[tr:\s*([a-z]+)=[^\]]+\]\1\./i) : null
  const target = assignment?.[1]
  const at = assignment ? text.indexOf(target + '.', visibleReply(raw.slice(0, assignment.index)).length) : -1

  return (
    <div className={assistant ? 'max-w-full self-start' : 'max-w-[94%] self-end'}>
      <div className={assistant ? 'text-[10px] text-amber-300' : 'text-right text-[10px] text-blue-300'}>
        {assistant ? 'Yukai' : t('chat.you')}
      </div>
      <div className={assistant ? 'mt-0.5' : 'mt-0.5 rounded-lg rounded-tr-sm bg-blue-400/15 px-2 py-1'}>
        {target && at >= 0 ? (
          <div className="wrap-anywhere">
            {text.slice(0, at).trim()}
            <strong className="block text-[20px] leading-tight font-semibold">{target}</strong>
            <span className="text-zinc-300">{text.slice(at + target.length + 1).trim()}</span>
          </div>
        ) : text && <div className="whitespace-pre-wrap wrap-anywhere">{text}</div>}
        {hasImage && <EnglishImages content={raw} />}
        {role === 'user' && Array.isArray(content) && content.map((part, i) =>
          part.type === 'image' && typeof part.image === 'string' && part.mediaType?.startsWith('image/') ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img key={i} src={'data:' + part.mediaType + ';base64,' + part.image} alt=""
              className="mt-1 max-h-32 max-w-44 rounded object-contain" />
          ) : null
        )}
      </div>
    </div>
  )
})

export function EnglishLessonChat({ messages, streaming, loading, error }: LessonChatProps) {
  const t = useTranslations()
  const scroller = useRef<HTMLDivElement>(null)
  const history = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const [showLatest, setShowLatest] = useState(false)

  // Быстрый локальный ответ добавляется в тот же кадр, что и фраза ученика.
  // Прокручиваем до отрисовки, иначе старое событие scroll может отключить слежение.
  const lastUser = messages.findLast(m => m.role === 'user')
  useLayoutEffect(() => {
    follow.current = true
  }, [lastUser])
  useLayoutEffect(() => {
    const viewport = scroller.current
    if (viewport && follow.current) viewport.scrollTop = viewport.scrollHeight
  }, [messages.length, streaming, loading])

  // Подстраиваемся и под позднюю загрузку иллюстраций. Когда ученик перечитывает
  // предыдущие реплики, оставляем его на месте до возврата в конец чата.
  useLayoutEffect(() => {
    const viewport = scroller.current
    const content = history.current
    if (!viewport || !content) return
    const scroll = () => {
      if (follow.current) viewport.scrollTop = viewport.scrollHeight
    }
    scroll()
    const observer = new ResizeObserver(scroll)
    observer.observe(content)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [])

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={scroller} role="log" aria-label={t('english.chat')} aria-busy={!!streaming}
        className="h-full overflow-y-auto overscroll-contain [scrollbar-width:thin]"
        onScroll={event => {
          const el = event.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
          setShowLatest(!follow.current)
        }}>
        <div ref={history} className="flex flex-col gap-2 px-3 py-2 text-[13px] leading-[1.4]">
          {messages.map((message, i) => <MessageRow key={i} {...message} />)}
          {streaming && <MessageRow role="assistant" content={streaming} />}
          {loading && !streaming && !error && messages.at(-1)?.role !== 'assistant' && (
            <div className="text-[11px] text-amber-200">Yukai · {t('chat.status.thinking')}…</div>
          )}
          {error && (
            <div role="alert" className="text-xs text-rose-300">
              {isNetworkError(error) ? t('common.networkError') : t('english.failed')}
            </div>
          )}
        </div>
      </div>
      {showLatest && (
        <button type="button" aria-label={t('english.latest')} title={t('english.latest')}
          className="absolute right-3 bottom-2 rounded-full border border-white/20 bg-zinc-800 p-1.5 text-amber-300 shadow-md hover:bg-zinc-700"
          onClick={() => {
            follow.current = true
            if (scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight
            setShowLatest(false)
          }}>
          <ArrowDown size={15} />
        </button>
      )}
    </div>
  )
}
