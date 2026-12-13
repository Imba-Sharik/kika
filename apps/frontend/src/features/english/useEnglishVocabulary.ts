'use client'

import { useEffect, useState, useSyncExternalStore } from 'react'
import { createVocabulary, type EnglishMemory } from './vocabulary'

export function useEnglishVocabulary() {
  const [store] = useState(createVocabulary)
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)

  useEffect(() => {
    const { electronAPI } = window as Window & { electronAPI?: EnglishMemory }
    let storage: Storage | undefined
    try { storage = window.localStorage } catch {}
    void store.load(electronAPI, storage)
    window.addEventListener('beforeunload', store.flushSession)
    return () => {
      window.removeEventListener('beforeunload', store.flushSession)
      store.flushSession()
    }
  }, [store])

  return {
    ...snapshot,
    getSnapshot: store.getSnapshot,
    addWords: store.addWords,
    setWordStatus: store.setWordStatus,
    applyTags: store.applyTags,
    flushSession: store.flushSession,
  }
}
