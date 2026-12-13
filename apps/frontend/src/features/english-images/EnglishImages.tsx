'use client'

import { extractMediaRequests } from '@/shared/yukai/persona'
import { englishImageProps } from './imageSource'
import { useEnglishImage } from './useEnglishImage'

function EnglishHint({ query }: { query: string }) {
  const hit = useEnglishImage(query)
  if (hit.text) return <span className="rounded border px-2 py-1 text-xs">{hit.text}</span>
  if (!hit.url) return null
  return (
    <figure className="flex w-32 flex-col gap-1 rounded border p-1 text-xs">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        {...englishImageProps(hit.url)}
        alt=""
        className="aspect-square w-full rounded object-contain"
        loading="lazy"
      />
      {hit.author && hit.authorUrl && (
        <a
          href={hit.authorUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="truncate text-[10px] text-gray-500 hover:underline"
        >
          © {hit.author}
        </a>
      )}
    </figure>
  )
}

export function EnglishImages({ content }: { content: string }) {
  const queries = new Set(extractMediaRequests(content)
    .filter(r => r.type === 'img')
    .map(r => r.query.toLowerCase().trim()))
  if (!queries.size) return null
  return (
    <div className="mt-2 flex flex-wrap gap-2 empty:hidden">
      {[...queries].map(query => <EnglishHint key={query} query={query} />)}
    </div>
  )
}
