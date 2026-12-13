'use client'

import { useEffect, useState } from 'react'
import { aiFetch } from '@/shared/api/aiFetch'
import { getAssetBaseUrl } from '@/shared/api/strapi'
import manifest from '../../../public/english/manifest.json'
import starter from '../english/starter.json'
import { loadCourse } from '../english/course/load'
import { resolveImageSource, textClues, type ImageSource } from './imageSource'

const clues = textClues(starter)
const photos = new Map<string, Promise<ImageSource>>()

// Чат и словарь могут запросить одну фотографию одновременно.
function fetchPhoto(word: string) {
  const cached = photos.get(word)
  if (cached) return cached
  const pending = aiFetch(`/unsplash?q=${encodeURIComponent(word)}&per_page=1`)
    .then(async (response): Promise<ImageSource> => {
      const photo = response.ok && (await response.json()).photos?.[0]
      if (!photo?.url) return { word }
      return { word, url: getAssetBaseUrl() + photo.url, author: photo.author, authorUrl: photo.authorUrl }
    })
    .catch(() => ({ word }))
    .then((source: ImageSource) => {
      if (!source.url) photos.delete(word)
      return source
    })
  photos.set(word, pending)
  return pending
}

export function useEnglishImage(query: string) {
  const local = resolveImageSource(query, manifest, clues)
  const [photo, setPhoto] = useState<ImageSource>()
  const lookup = local.url || local.text ? '' : local.word
  useEffect(() => {
    if (!lookup) return
    let active = true
    void loadCourse().then(course => {
      if (!active) return
      const text = course?.sentenceClues.get(lookup)
      if (text) setPhoto({ word: lookup, text })
      else if (course) void fetchPhoto(lookup).then(result => { if (active) setPhoto(result) })
    })
    return () => { active = false }
  }, [lookup])
  return lookup && photo?.word === lookup ? photo : local
}
