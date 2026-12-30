'use client'

import '@/shared/yukai/legacy-storage'
import { useEffect, useRef, useState } from 'react'
import { useSession } from 'next-auth/react'
import { isNetworkError } from '@/shared/api/networkError'
import { YukaiFace } from '@/widgets/yukai-face/YukaiFace'
import { AuthGateBubble } from '@/features/auth/ui/AuthGateBubble'
import { TrialStatusBubble } from '@/features/billing/TrialStatusBubble'
import { useTrialStatus } from '@/features/billing/useTrialStatus'
import { useSpotifyVoice } from '@/features/spotify/useSpotifyVoice'
import { useFishVoiceAgent } from '@/features/mic-input/useFishVoiceAgent'
import { MicBars } from '@/features/mic-input/MicBars'
import { EnglishImages } from '@/features/english-images/EnglishImages'
import { TOOLS_TRIGGER_RE, useChat } from '@/features/chat/useChat'
import { isMusicRequest, spelledArtist } from '@/features/spotify/voiceCommand'
import { SettingsPanel } from '@/features/settings/SettingsPanel'
import { RadialMenu } from '@/widgets/radial-menu/RadialMenu'
import { SettingsPluginsHost } from '@/features/plugin-system/PluginHost'
import { BUILTIN_PLUGINS } from '@/features/plugin-system/registry'
import { useEnabledPlugins } from '@/features/plugin-system/useEnabledPlugins'
import { YukaiContextProvider } from '@/features/plugin-system/YukaiContextProvider'
import {
  PluginProviders,
  CharacterOverlayHost,
  PanelHost,
} from '@/features/plugin-system/PluginHost'
import type { YukaiContext } from '@/features/plugin-system/types'
import {
  stripMediaTags,
  type Emotion,
  type Language,
} from '@/shared/yukai/persona'
import { NextIntlClientProvider, useLocale, useTranslations } from 'next-intl'
import { BUILTIN_CHARACTERS } from '@/shared/yukai/characters'
import { DEFAULT_VOICE_ID, findVoice, getDefaultVoiceForLocale } from '@/shared/yukai/voices'
import { detectLanguage } from '@/shared/yukai/detectLanguage'

// Все 9 messages JSON импортируются статически — нужны для мгновенной смены
// языка в overlay через NextIntlClientProvider (без full navigation Next.js).
// Bundle-size: ~50KB total для overlay chunk.
import enMessages from '../../../../messages/en.json'
import ruMessages from '../../../../messages/ru.json'
import jaMessages from '../../../../messages/ja.json'
import koMessages from '../../../../messages/ko.json'
import zhMessages from '../../../../messages/zh.json'
import deMessages from '../../../../messages/de.json'
import frMessages from '../../../../messages/fr.json'
import ptMessages from '../../../../messages/pt.json'
import esMessages from '../../../../messages/es.json'

const ALL_MESSAGES: Record<string, Record<string, unknown>> = {
  en: enMessages, ru: ruMessages, ja: jaMessages, ko: koMessages,
  zh: zhMessages, de: deMessages, fr: frMessages, pt: ptMessages, es: esMessages,
}

// Фиксированные настройки — как в chat-test с дефолтами
const CHARACTER = BUILTIN_CHARACTERS[0]
// Sonnet 4.6 — лучше следует instruction'ам в mixed-context (memory ru + ja input → ja ответ).

const MIC_STORAGE_KEY = 'yukai:overlay:micDeviceId'
const VOICE_STORAGE_KEY = 'yukai:overlay:voiceId'

// Устаревшие [APPEND:]/[WRITE:] текстовые теги больше не используются —
// memory операции идут через настоящие tool_calls. Но стрипать теги из
// рендера чата нужно на случай если Claude в старом стиле пришлёт.
function stripMemoryTags(text: string): string {
  return text
    .replace(/\[APPEND:[^\]]+\][\s\S]*?\[\/APPEND\]/g, '')
    .replace(/\[WRITE:[^\]]+\][\s\S]*?\[\/WRITE\]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const noDragStyle = { WebkitAppRegion: 'no-drag' } as React.CSSProperties
const kbdStyle: React.CSSProperties = {
  display: 'inline-block',
  padding: '1px 5px',
  background: 'rgba(255,255,255,0.1)',
  border: '1px solid rgba(255,255,255,0.15)',
  borderRadius: 3,
  fontSize: 10,
  fontFamily: 'monospace',
  color: '#e5e7eb',
}

// Локаль overlay-а живёт в client-state (не URL) — смена языка мгновенная,
// без навигации Next.js. Лендинг остаётся URL-routed для SEO.
// localStorage persistит выбор между запусками. NextIntlClientProvider раздаёт
// messages через useTranslations/useLocale во все child-компоненты.
const LOCALE_STORAGE_KEY = 'yukai:overlay:locale'

export default function OverlayWithLocale() {
  const urlLocale = useLocale()
  const [locale, setLocale] = useState<string | null>(null)
  useEffect(() => {
    let initial = urlLocale
    try {
      const saved = localStorage.getItem(LOCALE_STORAGE_KEY)
      if (saved && Object.hasOwn(ALL_MESSAGES, saved)) initial = saved
    } catch {}
    // eslint-disable-next-line react-hooks/set-state-in-effect -- настройки и доступность плагинов Electron известны только после гидратации
    setLocale(initial)
  }, [urlLocale])
  if (!locale) return null
  const onLocaleChange = (l: string) => {
    setLocale(l)
    try { localStorage.setItem(LOCALE_STORAGE_KEY, l) } catch {}
  }
  return (
    <NextIntlClientProvider locale={locale} messages={ALL_MESSAGES[locale]}>
      <OverlayPage onLocaleChange={onLocaleChange} />
    </NextIntlClientProvider>
  )
}

function OverlayPage({ onLocaleChange }: { onLocaleChange: (l: string) => void }) {
  // i18n — useTranslations берёт строки из NextIntlClientProvider выше (наш state)
  const tt = useTranslations()
  const currentLocale = useLocale()
  // Auth-state — если юзер не залогинен, поверх персонажа покажется AuthGateBubble
  // (паттерн как у onboarding-tooltip'а). До login AI-вызовы возвращают 403,
  // так что overlay рендерится но юзер не может говорить пока не зарегается.
  const { data: session, status: sessionStatus } = useSession()
  // messages/streaming/loading/speaking/error живут в useChat (см. ниже)
  const [emotion, setEmotion] = useState<Emotion>('neutral')
  const [audioEl, setAudioEl] = useState<HTMLAudioElement | null>(null)
  const [mics, setMics] = useState<MediaDeviceInfo[]>([])
  // Все localStorage-state'ы стартуют с дефолтов (одинаковых SSR↔CSR) и подхватываются
  // в useEffect — иначе hydration mismatch на каждом из <select value=...>.
  const [micDeviceId, setMicDeviceId] = useState<string>('')
  const [voiceId, setVoiceId] = useState<string>(DEFAULT_VOICE_ID)
  /* eslint-disable react-hooks/set-state-in-effect -- localStorage init требует setState (нет другого способа без hydration mismatch) */
  useEffect(() => {
    try {
      const m = localStorage.getItem(MIC_STORAGE_KEY)
      if (m) setMicDeviceId(m)
      const v = localStorage.getItem(VOICE_STORAGE_KEY)
      if (v) setVoiceId(v)
    } catch {}
  }, [])
  /* eslint-enable react-hooks/set-state-in-effect */
  const voice = findVoice(voiceId, [])
  function selectVoice(id: string) {
    setVoiceId(id)
    try { localStorage.setItem(VOICE_STORAGE_KEY, id) } catch {}
  }
  // Версия для ручного выбора из Settings — отмечает user-picked флаг,
  // чтобы автоподбор по локали не перезаписывал выбор.
  function selectVoiceManually(id: string) {
    selectVoice(id)
    try { localStorage.setItem('yukai:overlay:voice-user-picked', 'true') } catch {}
  }
  // При смене локали — всегда переключаем на дефолтный voice для нового языка
  // (ru→Mita, ja→フェルン и т.д.). Юзер может вручную выбрать другой — выбор
  // продержится до следующей смены locale. Сбрасываем user-picked флаг чтобы
  // следующий auto-pick тоже сработал.
  /* eslint-disable react-hooks/set-state-in-effect -- voice auto-pick on locale change */
  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      const recommended = getDefaultVoiceForLocale(currentLocale)
      if (recommended !== voiceId) {
        setVoiceId(recommended)
        localStorage.setItem(VOICE_STORAGE_KEY, recommended)
        localStorage.removeItem('yukai:overlay:voice-user-picked')
      }
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentLocale])
  /* eslint-enable react-hooks/set-state-in-effect */
  // Source of truth для языка ответа Yukai — URL-локаль через next-intl.
  // Меняется через LocalePicker (Header / Settings) — он зовёт router.replace.
  // localStorage LANGUAGE_KEY оставлен только для legacy-миграции (старые версии
  // хранили 'ru'/'en' там), сейчас не используется.
  const language = currentLocale as Language
  // Меняет client-locale в OverlayWithLocale через колбэк — мгновенный
  // re-render overlay с новыми messages, без navigation.
  const selectLanguage = (l: Language) => {
    onLocaleChange(l)
  }
  const [compact, setCompact] = useState(true)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // Показываем первую подсказку «как начать разговор» один раз. Ключ версионирован —
  // при значительных правках онбординга бампай суффикс, юзеры увидят обновлённую версию.
  const ONBOARDING_KEY = 'yukai:onboarding-seen-v1'
  // Default false на SSR и первом рендере → совпадает с клиентом → нет hydration mismatch.
  // useEffect читает localStorage уже после маунта.
  const [showOnboarding, setShowOnboarding] = useState(false)
  /* eslint-disable react-hooks/set-state-in-effect -- localStorage init */
  useEffect(() => {
    try {
      if (localStorage.getItem(ONBOARDING_KEY) !== 'true') setShowOnboarding(true)
    } catch {}
  }, [])
  /* eslint-enable react-hooks/set-state-in-effect */
  function dismissOnboarding() {
    setShowOnboarding(false)
    try { localStorage.setItem(ONBOARDING_KEY, 'true') } catch {}
  }
  function showOnboardingAgain() {
    try { localStorage.removeItem(ONBOARDING_KEY) } catch {}
    setShowOnboarding(true)
  }

  const [menuOpen, setMenuOpen] = useState(false)
  // Активная панель плагина (music, dict, english и др.) — один ID за раз, null = закрыто.
  const [activePluginPanel, setActivePluginPanel] = useState<string | null>(null)
  // profile.md кэшируется в state при старте — Кика знает юзера с первого сообщения
  const [profileMd, setProfileMd] = useState<string>('')
  const audioElRef = useRef<HTMLAudioElement | null>(null)
  const messagesEndRef = useRef<HTMLDivElement>(null)

  // Trial / subscription статус. isBlocked = trial истёк или подписка просрочена —
  // блокируем мик и chat-input. Баббл рядом с персонажем объяснит юзеру почему.
  const trial = useTrialStatus(sessionStatus === 'authenticated' ? session?.strapiJwt : undefined)
  // localStorage ключ для dismiss warning'а — уникальный per-day чтобы он
  // не назойничал в течение одного дня но возвращался следующим утром.
  const dismissKey = `yukai:trial-dismissed:${new Date().toISOString().slice(0, 10)}`
  const [trialDismissed, setTrialDismissed] = useState(false)
  /* eslint-disable react-hooks/set-state-in-effect -- localStorage init */
  useEffect(() => {
    try {
      if (localStorage.getItem(dismissKey) === 'true') setTrialDismissed(true)
    } catch {}
  }, [dismissKey])
  /* eslint-enable react-hooks/set-state-in-effect */
  function dismissTrial() {
    setTrialDismissed(true)
    try { localStorage.setItem(dismissKey, 'true') } catch {}
  }
  // Показываем баббл если: статус не 'ok' И (это блок ИЛИ юзер не дисмиссил warning сегодня)
  const showTrialBubble = trial.status !== 'ok' && (trial.isBlocked || !trialDismissed)

  // Главный чат-пайплайн вынесен в useChat — хук держит messages/streaming/loading/speaking/error.
  // Plugin registry — фильтруем по enabled-state юзера. Объявлено здесь,
  // чтобы передать plugins в useChat (для injectSystemContext/onChatResponse).
  const { isEnabled, setEnabled } = useEnabledPlugins()
  const activePlugins = BUILTIN_PLUGINS.filter(p => isEnabled(p.id) && (!p.available || p.available()))
  const englishActive = isEnabled('english')

  // English-plugin: динамический voice/speed по детекту языка предложения.
  // Yukai говорит на английском (immersion), но при lifeline ("по-русски") отвечает
  // короткой русской фразой — нужен русский voice. Speed=0.9 для английского — A2-B1
  // легче воспринимает на слух чуть замедленную речь.
  const resolveTts = englishActive
    ? (sentence: string) => {
        const lang = detectLanguage(sentence)
        if (lang === 'ru') {
          // Если UI-локаль уже русская — берём выбранный юзером voice; иначе дефолт ru
          const v = currentLocale === 'ru' ? voice : findVoice(getDefaultVoiceForLocale('ru'), [])
          return { voice: v }
        }
        if (lang === 'en') {
          const v = currentLocale === 'en' ? voice : findVoice(getDefaultVoiceForLocale('en'), [])
          return { voice: v, speed: 0.9 }
        }
        return { voice }
      }
    : undefined

  const chat = useChat({
    persona: CHARACTER.persona,
    language,
    voice,
    resolveTts,
    profileMd,
    plugins: activePlugins,
    audioElRef,
    audioEl,
    onEmotion: setEmotion,
    onProfileUpdate: setProfileMd,
  })

  // Пока юзер диктует (Right Alt hold), Fish паузится — иначе ловит ту же
  // речь параллельно и шлёт в чат, и Yukai отвечает на твою диктовку.
  const [dictating, setDictating] = useState(false)
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const api = (window as any).electronAPI
    if (!api) return
    const unsubs: Array<(() => void) | undefined> = []
    if (api.onDictationStart) unsubs.push(api.onDictationStart(() => setDictating(true)))
    if (api.onDictationStop) unsubs.push(api.onDictationStop(() => setDictating(false)))
    return () => { unsubs.forEach((fn) => { if (typeof fn === 'function') fn() }) }
  }, [])

  const mic = useFishVoiceAgent({
    onInterim: () => {
      if (chat.speaking || chat.loading) chat.interrupt()
    },
    enabled: !!session,
    paused: dictating || trial.isBlocked,
    deviceId: micDeviceId || undefined,
    onEmotion: setEmotion,
    onMessage: (role, content): boolean => {
      if (role === 'user') {
        // «Продолжи», «переведи» и «повтори» на уроке — ответы преподавателю.
        if (handlePluginCommand(content)) return true
        if (musicVoice.consume(content, spelledArtist(content, chat.messages), chat.messages)) return true
        const musicRequested = activePlugins.some(p => p.playMusic) && isMusicRequest(content, chat.messages)
        if (musicRequested || TOOLS_TRIGGER_RE.test(content)) {
          void chat.send(content)
          return true
        }
      }
      chat.setMessages(messages => [...messages, { role, content }])
      if (role === 'assistant') {
        for (const plugin of activePlugins) {
          try {
            plugin.onChatResponse?.(content)
          } catch (error) {
            console.error(`[chat] plugin ${plugin.id} onChatResponse failed:`, error)
          }
        }
      }
      return false
    },
  })
  const micReady = mic.state === 'listening' || mic.state === 'transcribing'
  const speaking = chat.speaking || mic.speaking
  const thinking = chat.loading || mic.state === 'transcribing'
  const musicVoice = useSpotifyVoice(isEnabled('spotify'), chat.interrupt,
    chat.localMessage, currentLocale, activePlugins.find(p => p.recognizeMusic)?.recognizeMusic)
  const chatStreaming = mic.streaming || chat.streaming

  // Dictation и Music — теперь плагины. Их Provider'ы монтируются в
  // PluginProviders ниже, включая IPC-подписки и хоткеи.

  // Core API для плагинов
  const yukaiCtx: YukaiContext = {
    chat: {
      send: chat.send,
      thread: chat.thread,
      onResponse: () => () => {}, // TODO: реализовать подписку на финальные ответы
    },
    memory: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      read: (path) => ((window as any).electronAPI?.readMemoryFile?.(path) ?? Promise.resolve(null)),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      write: (path, content) => ((window as any).electronAPI?.writeMemoryFile?.(path, content) ?? Promise.resolve(false)),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      append: (path, text) => ((window as any).electronAPI?.appendMemoryFile?.(path, text) ?? Promise.resolve(false)),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      list: (dir) => ((window as any).electronAPI?.listMemoryFiles?.(dir ?? '') ?? Promise.resolve([])),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      openFolder: () => (window as any).electronAPI?.openMemoryFolder?.(),
    },
    tts: {
      enqueue: () => {}, // TODO: в useChat добавить публичный enqueue для плагинов
    },
    ui: {
      openPanel: (id) => {
        setSettingsOpen(false)
        setCompact(true)
        setActivePluginPanel(id)
      },
      closePanel: () => setActivePluginPanel(null),
      setEmotion,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      openExternal: (url) => (window as any).electronAPI?.openExternal?.(url),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      copyImageToClipboard: (dataUrl) => (window as any).electronAPI?.copyImageToClipboard?.(dataUrl),
      closeChat: () => setCompact(true),
    },
    language,
  }

  // Ref на mic — чтобы IPC-эффект не пересоздавался на каждый рендер.
  const micToggleRef = useRef(mic.toggle)
  useEffect(() => { micToggleRef.current = mic.toggle })

  // Ctrl+Z mic-toggle — единственный хоткей, который живёт на уровне core.
  // onDictationStart/Stop и onMusicStart/Stop подписывают соответствующие плагины.
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const api = (window as any).electronAPI
    if (!api) return
    const unsubs: Array<(() => void) | undefined> = []
    if (api.onMicToggle) unsubs.push(api.onMicToggle(() => micToggleRef.current()))
    return () => { unsubs.forEach((fn) => { if (typeof fn === 'function') fn() }) }
  }, [])

  type PanelName = 'chat' | 'music' | 'dict' | 'english' | 'settings'
  // Открыть одну панель — остальные закрыть. Клик по активной → закрыть всё.
  // Плагины (music, dictation) используют activePluginPanel; встроенные
  // (english, settings, chat) — собственные boolean states.
  function togglePanel(name: PanelName) {
    const isChatOpen = !compact
    const currentlyOpen: PanelName | null = settingsOpen
      ? 'settings'
      : activePluginPanel === 'music'
      ? 'music'
      : activePluginPanel === 'dictation'
      ? 'dict'
      : activePluginPanel === 'english'
      ? 'english'
      : isChatOpen
      ? 'chat'
      : null
    const target: PanelName | null = currentlyOpen === name ? null : name
    setCompact(target !== 'chat')
    const pluginId =
      target === 'music' ? 'music' :
      target === 'dict' ? 'dictation' :
      target === 'english' ? 'english' : null
    setActivePluginPanel(pluginId)
    setSettingsOpen(target === 'settings')
  }

  // profile.md — грузим один раз на старте, чтобы первый ответ был быстрым.
  // Английский словарь загружается своим хуком useEnglishVocabulary.
  useEffect(() => {
    ;(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const api = (window as any).electronAPI
      if (!api?.readMemoryFile) return
      const profile = await api.readMemoryFile('profile.md')
      if (profile && profile.trim()) setProfileMd(profile)
    })()
  }, [])

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [chat.messages, chatStreaming])

  useEffect(() => {
    // micDeviceId уже загружен через lazy useState initializer
    async function loadMics() {
      try {
        const devs = await navigator.mediaDevices.enumerateDevices()
        setMics(devs.filter((d) => d.kind === 'audioinput'))
      } catch (e) {
        console.error('[overlay] mic enumerate failed:', e)
      }
    }
    void loadMics()
  }, [settingsOpen, micReady])

  function selectMic(id: string) {
    setMicDeviceId(id)
    try { localStorage.setItem(MIC_STORAGE_KEY, id) } catch {}
  }

  // Все пост-обработки финального ответа теперь через plugin.onChatResponse
  // (englishPlugin извлекает слова/теги, open panel и т.д.)
  function handlePluginCommand(userText: string) {
    for (const p of activePlugins) {
      if (p.handleCommand?.(userText, yukaiCtx)) return true
    }
    return false
  }

  // Click-through: окно по умолчанию пропускает клики на десктоп под ним
  // (setIgnoreMouseEvents(true, {forward:true}) в main.js). При hover на
  // интерактивный элемент с data-interactive — переключаем ignore=false,
  // при уходе — обратно true. Делегируем через pointermove на root.
  // throttle через requestAnimationFrame чтобы не спамить IPC.
  const ignoreRef = useRef(true)
  const rafRef = useRef<number | null>(null)
  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (rafRef.current !== null) return
    const target = e.target as Element
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null
      const interactive = target.closest('[data-interactive="true"]') !== null
      const shouldIgnore = !interactive
      if (shouldIgnore !== ignoreRef.current) {
        ignoreRef.current = shouldIgnore
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(window as any).electronAPI?.setMouseIgnore?.(shouldIgnore)
      }
    })
  }

  return (
    <YukaiContextProvider value={yukaiCtx}>
      {/* Provider'ы ВСЕХ плагинов всегда монтируются — чтобы тогглы в настройках
          не перестраивали React-дерево и не сбрасывали скролл/фокус.
          Хосты ниже уже фильтруют по activePlugins — слоты отключенных
          плагинов просто не рендерятся. */}
      <PluginProviders plugins={BUILTIN_PLUGINS} ctx={yukaiCtx}>
    <div
      className="fixed inset-0"
      style={{ background: 'transparent' }}
      onPointerMove={handlePointerMove}
    >
      {/* Персонаж — абсолютно позиционирован внизу-слева, НЕ двигается при toggle чата */}
      <div
        data-interactive="true"
        style={{
          position: 'absolute',
          bottom: 0,
          left: 0,
          width: 200,
          height: 240,
          cursor: 'grab',
          display: 'flex',
          alignItems: 'flex-end',
          justifyContent: 'center',
          userSelect: 'none',
          zIndex: 2,
        }}
        onMouseDown={(e) => {
          if (e.button !== 0) return // только левая кнопка = drag
          let lastX = e.screenX
          let lastY = e.screenY
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const api = (window as any).electronAPI
          const onMove = (ev: MouseEvent) => {
            const dx = ev.screenX - lastX
            const dy = ev.screenY - lastY
            if (dx || dy) {
              api?.moveWindowBy?.(dx, dy)
              lastX = ev.screenX
              lastY = ev.screenY
            }
          }
          const onUp = () => {
            window.removeEventListener('mousemove', onMove)
            window.removeEventListener('mouseup', onUp)
          }
          // Клик-toggle убран — был источник случайного отключения мика. Для toggle —
          // только Ctrl+Z или маленькая кнопка MicBars под персонажем.
          window.addEventListener('mousemove', onMove)
          window.addEventListener('mouseup', onUp)
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          setMenuOpen((v) => !v)
        }}
      >
        <YukaiFace emotion={emotion} audio={audioEl} size={180} />

        {/* AuthGate: пока юзер не залогинен — показываем баббл с регистрацией/входом
            рядом с персонажем. Onboarding ниже скрыт пока auth не пройден.
            sessionStatus 'loading' → ничего не показываем (избегаем flash). */}
        {sessionStatus !== 'loading' && !session && (
          <AuthGateBubble />
        )}

        {/* Trial/subscription баббл — показываем только залогиненным.
            Имеет приоритет над онбордингом: если trial expired или warning,
            юзеру важнее узнать что AI отключился, а не "как начать разговор". */}
        {session && showTrialBubble && (
          <TrialStatusBubble
            status={trial.status}
            quota={trial.quota}
            onDismiss={trial.isBlocked ? undefined : dismissTrial}
          />
        )}

        {/* Онбординг: показывается один раз при первом запуске справа от персонажа.
            Объясняет главное — Ctrl+Z чтобы начать разговор. Dismiss → localStorage.
            Скрыт пока юзер не залогинен — иначе перекроется AuthGateBubble.
            Также не показываем когда висит trial-баббл — две всплывающие подсказки рядом
            с персонажем перекрывают друг друга и мешают читать. */}
        {session && showOnboarding && !showTrialBubble && (
          <div
            onMouseDown={(e) => e.stopPropagation()}
            style={{
              ...noDragStyle,
              position: 'absolute',
              bottom: 60,
              left: 200,
              width: 220,
              padding: '12px 14px',
              background: 'linear-gradient(135deg, rgba(236,72,153,0.95), rgba(139,92,246,0.95))',
              color: 'white',
              borderRadius: 10,
              fontSize: 12,
              lineHeight: 1.4,
              boxShadow: '0 6px 20px rgba(139,92,246,0.4)',
              zIndex: 10,
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: 6 }}>{tt('onboarding.greet')} 👋</div>
            <div style={{ marginBottom: 10 }}>
              {tt('onboarding.text1')} <kbd style={{
                padding: '1px 6px',
                borderRadius: 3,
                background: 'rgba(0,0,0,0.3)',
                fontFamily: 'ui-monospace, monospace',
                fontSize: 11,
              }}>Ctrl+Z</kbd> {tt('onboarding.text2')}
              <span style={{
                display: 'inline-flex',
                gap: 2,
                alignItems: 'center',
                marginLeft: 4,
                padding: '2px 6px',
                background: 'rgba(0,0,0,0.3)',
                borderRadius: 4,
                verticalAlign: 'middle',
              }}>
                <span style={{ width: 2, height: 6, background: '#22c55e' }} />
                <span style={{ width: 2, height: 10, background: '#22c55e' }} />
                <span style={{ width: 2, height: 8, background: '#22c55e' }} />
                <span style={{ width: 2, height: 12, background: '#22c55e' }} />
                <span style={{ width: 2, height: 7, background: '#22c55e' }} />
              </span>
              <br />
              {tt('onboarding.text3')}
            </div>
            <div
              style={{
                marginBottom: 8,
                padding: '6px 8px',
                background: 'rgba(0,0,0,0.25)',
                borderRadius: 6,
                fontSize: 11,
                lineHeight: 1.35,
              }}
            >
              <div style={{ marginBottom: 4, opacity: 0.85 }}>
                {tt('onboarding.mic.hint')}
              </div>
              <button
                type="button"
                onClick={() => {
                  setSettingsOpen(true)
                  dismissOnboarding()
                }}
                style={{
                  background: 'transparent',
                  border: 'none',
                  padding: 0,
                  color: 'white',
                  fontSize: 11,
                  fontWeight: 600,
                  textDecoration: 'underline',
                  textUnderlineOffset: 2,
                  cursor: 'pointer',
                }}
              >
                ⚙ {tt('onboarding.mic.cta')}
              </button>
            </div>
            <button
              type="button"
              onClick={dismissOnboarding}
              style={{
                width: '100%',
                padding: '6px 10px',
                background: 'rgba(255,255,255,0.2)',
                border: '1px solid rgba(255,255,255,0.3)',
                borderRadius: 6,
                color: 'white',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {tt('onboarding.dismiss')}
            </button>
            {/* Стрелочка к персонажу */}
            <div style={{
              position: 'absolute',
              left: -8,
              bottom: 20,
              width: 0,
              height: 0,
              borderTop: '8px solid transparent',
              borderBottom: '8px solid transparent',
              borderRight: '8px solid rgba(236,72,153,0.95)',
            }} />
          </div>
        )}

        {/* Мик-бары поверх персонажа (нижняя треть): статус hands-free, клик = toggle.
            Скрываем при открытом радиал-меню — чтобы не перекрывать кнопки. */}
        <div
          onMouseDown={(e) => e.stopPropagation()}
          style={{
            position: 'absolute',
            bottom: 12,
            left: '50%',
            transform: menuOpen ? 'translateX(-50%) scale(0.5)' : 'translateX(-50%) scale(1)',
            opacity: menuOpen ? 0 : 1,
            pointerEvents: menuOpen ? 'none' : 'auto',
            transition: 'opacity 180ms ease-out, transform 180ms ease-out',
            zIndex: 3,
          }}
        >
          <MicBars
            state={mic.state}
            micLevel={mic.level}
            onClick={mic.toggle}
            error={mic.error}
          />
        </div>

        {(() => {
          // Собираем items без явных углов — углы распределятся равномерно
          // по дуге от -90° (верх) до 135° (низ-лево), 225° всего.
          // Порядок: Чат → плагины (в порядке регистрации) → Память → Настройки.
          const pluginItems = activePlugins
            .filter((p) => p.slots?.radial)
            .map((p) => {
              // Если в messages есть plugin.<id>.title — используем перевод,
              // иначе fallback на title из манифеста плагина.
              const i18nKey = `plugin.${p.id}.title`
              const translated = tt.has(i18nKey) ? tt(i18nKey) : p.slots!.radial!.title
              return {
                icon: p.icon,
                title: translated === i18nKey ? p.slots!.radial!.title : translated,
                action: () => {
                  if (activePluginPanel === p.id) yukaiCtx.ui.closePanel()
                  else p.slots!.radial!.onClick(yukaiCtx)
                  setMenuOpen(false)
                },
              }
            })
          const rawItems = [
            { icon: '💬', title: tt('menu.chat'), action: () => { togglePanel('chat'); setMenuOpen(false) } },
            ...pluginItems,
            {
              icon: '🧠',
              title: tt('menu.memory'),
              action: () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const api = (window as any).electronAPI
                api?.openMemoryFolder?.()
                setMenuOpen(false)
              },
            },
            { icon: '⚙', title: tt('menu.settings'), action: () => { togglePanel('settings'); setMenuOpen(false) } },
          ]
          const ARC_START = -90
          const ARC_END = 135
          const step = rawItems.length > 1 ? (ARC_END - ARC_START) / (rawItems.length - 1) : 0
          const items = rawItems.map((it, i) => ({
            ...it,
            angle: rawItems.length > 1 ? ARC_START + step * i : 0,
          }))
          return <RadialMenu open={menuOpen} items={items} />
        })()}
        {/* Индикаторы статуса от плагинов (music LISTENING/RECOGNIZING и т.п.) */}
        <CharacterOverlayHost plugins={activePlugins} ctx={yukaiCtx} />
      </div>
      <style>{`@keyframes pulse { 0%,100% { opacity: 1 } 50% { opacity: 0.3 } }`}</style>

      {/* Чат — абсолют справа, display toggle (zero layout shift) */}
      <div
        data-interactive="true"
        style={{
          ...noDragStyle,
          display: compact ? 'none' : 'flex',
          position: 'absolute',
          top: 4,
          right: 4,
          bottom: 4,
          left: 204,
          background: 'rgba(0,0,0,0.8)',
          color: 'white',
          flexDirection: 'column',
          fontFamily: 'system-ui, sans-serif',
          fontSize: 12,
          borderRadius: 8,
          overflow: 'hidden',
          zIndex: 1,
        }}
      >
        {/* Header со статусом + закрытие */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '8px 10px',
            borderBottom: '1px solid rgba(255,255,255,0.08)',
            fontSize: 11,
          }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: '50%',
              background: (chat.error || mic.error)
                ? '#ef4444'
                : speaking
                  ? '#22c55e'
                  : thinking
                    ? '#f59e0b'
                    : '#6b7280',
              boxShadow: speaking || thinking ? `0 0 8px currentColor` : 'none',
              transition: 'background 200ms, box-shadow 200ms',
            }}
          />
          <span style={{ color: '#fbbf24', fontWeight: 600 }}>Yukai</span>
          <span style={{ color: '#9ca3af' }}>·</span>
          <span style={{ color: '#d1d5db', flex: 1 }}>
            {(chat.error || mic.error) ? tt('chat.status.error') : speaking ? tt('chat.status.speaking') : thinking ? tt('chat.status.thinking') : tt('chat.status.ready')}
          </span>
          {mic.sttDiagnostics && (
            <span className="text-[10px]" title="RTT — двусторонняя задержка WebRTC до LiveKit. Черновик и финал отсчитываются от последнего сигнала микрофона.">
              STT {Math.round(mic.sttDiagnostics.finalMs)} ms
              {mic.sttDiagnostics.interimMs !== null && (
                <> · {currentLocale === 'ru' ? 'черновик' : 'interim'} {Math.round(mic.sttDiagnostics.interimMs)} ms</>
              )}
              {mic.sttDiagnostics.rttMs !== null && <> · RTT {Math.round(mic.sttDiagnostics.rttMs)} ms</>}
            </span>
          )}
          {mic.lastTimings && (
            <span
              style={{ color: '#9ca3af', fontSize: 10, fontVariantNumeric: 'tabular-nums', marginRight: 8 }}
              title={currentLocale === 'ru' ? 'Время от готовой расшифровки Fish' : 'Time from finalized Fish transcript'}
            >
              ⏱ {currentLocale === 'ru' ? 'От STT' : 'From STT'} · {currentLocale === 'ru' ? 'текст' : 'text'} {(mic.lastTimings.textMs / 1000).toFixed(2)}s
              {mic.lastTimings.audioMs !== null && (
                <> · {currentLocale === 'ru' ? 'звук' : 'audio'} {(mic.lastTimings.audioMs / 1000).toFixed(2)}s</>
              )}
              {mic.lastTimings.fromSpeechEndMs !== null && (
                <> · {currentLocale === 'ru' ? 'от конца речи' : 'from speech end'} ≈{(mic.lastTimings.fromSpeechEndMs / 1000).toFixed(2)}s</>
              )}
            </span>
          )}
          <button
            onClick={() => togglePanel('chat')}
            title={tt('overlay.closeChat')}
            style={{
              width: 22,
              height: 22,
              borderRadius: '50%',
              background: 'rgba(255,255,255,0.05)',
              border: '1px solid rgba(255,255,255,0.1)',
              color: '#9ca3af',
              cursor: 'pointer',
              fontSize: 14,
              lineHeight: 1,
              padding: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            ×
          </button>
        </div>

        {(isNetworkError(chat.error) || isNetworkError(mic.error)) && (
          <div role="alert" className="shrink-0 px-3 pt-2 text-xs text-rose-300">
            {tt('common.networkError')}
          </div>
        )}
        <div style={{ flex: 1, overflowY: 'auto', padding: 8 }}>
          {chat.messages.length === 0 && !chatStreaming && (
            <div style={{ color: '#888', fontStyle: 'italic', padding: '8px 4px', lineHeight: 1.5 }}>
              {tt('onboarding.text1')} <kbd style={kbdStyle}>Ctrl+Z</kbd> {tt('onboarding.text2')}
              <span style={{
                display: 'inline-flex',
                gap: 2,
                alignItems: 'center',
                marginLeft: 4,
                padding: '2px 6px',
                background: 'rgba(0,0,0,0.3)',
                borderRadius: 4,
                verticalAlign: 'middle',
              }}>
                <span style={{ width: 2, height: 6, background: '#22c55e' }} />
                <span style={{ width: 2, height: 10, background: '#22c55e' }} />
                <span style={{ width: 2, height: 8, background: '#22c55e' }} />
                <span style={{ width: 2, height: 12, background: '#22c55e' }} />
                <span style={{ width: 2, height: 7, background: '#22c55e' }} />
              </span>
            </div>
          )}
          {chat.messages.map((m, i) => {
            // Multimodal content — массив частей (text + image).
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const parts = Array.isArray(m.content) ? (m.content as any[]) : []
            const imageParts = parts.filter((p) => p?.type === 'image')
            const raw = typeof m.content === 'string'
              ? m.content
              : parts
                  .filter((p) => p?.type === 'text')
                  .map((p) => p.text)
                  .join(' ')
            const isAssistant = m.role === 'assistant'
            const displayText = isAssistant && !m.localOnly
              ? stripMemoryTags(stripMediaTags(raw).replace(/\[(?:correct|wrong|hard):[^\]]*\]/gi, '').replace(/\[\w+\]/g, '')).trim()
              : raw
            return (
              <div key={i} style={{ marginBottom: 8 }}>
                <div style={{ color: isAssistant ? '#fbbf24' : '#60a5fa', fontSize: 10 }}>
                  {isAssistant ? 'Yukai' : tt('chat.you')}
                </div>
                <div style={{ whiteSpace: 'pre-wrap' }}>{displayText}</div>
                {imageParts.length > 0 && (
                  <div style={{ display: 'flex', gap: 4, marginTop: 4, flexWrap: 'wrap' }}>
                    {imageParts.map((p, idx) => (
                      /* eslint-disable-next-line @next/next/no-img-element */
                      <img
                        key={idx}
                        src={`data:${p.mediaType};base64,${p.image}`}
                        alt="скриншот"
                        style={{
                          maxWidth: 140,
                          maxHeight: 100,
                          borderRadius: 4,
                          border: '1px solid rgba(255,255,255,0.1)',
                          objectFit: 'cover',
                        }}
                      />
                    ))}
                  </div>
                )}
                {isAssistant && !m.localOnly && <EnglishImages content={raw} />}
              </div>
            )
          })}
          {chatStreaming && (
            <div style={{ marginBottom: 8 }}>
              <div style={{ color: '#fbbf24', fontSize: 10, display: 'flex', gap: 8, alignItems: 'center' }}>
                <span>Yukai</span>
              </div>
              <div style={{ whiteSpace: 'pre-wrap' }}>
                {stripMemoryTags(stripMediaTags(chatStreaming).replace(/\[(?:correct|wrong|hard):[^\]]*\]/gi, '').replace(/\[\w+\]/g, '')).trim()}
              </div>
              <EnglishImages content={chatStreaming} />
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* Кнопка настроек убрана — Settings доступны через радиал-меню (правый клик
            на персонажа). В чате достаточно лишнего места без дублирующей кнопки. */}
      </div>

      <div data-interactive="true" style={{ display: 'contents' }}>
        <PanelHost plugins={activePlugins} activeId={activePluginPanel} ctx={yukaiCtx} />
      </div>

      {settingsOpen && (
        <div data-interactive="true" style={{ display: 'contents' }}>
          <SettingsPanel
            micDeviceId={micDeviceId}
            mics={mics}
            onSelectMic={selectMic}
            voiceId={voiceId}
            onSelectVoice={selectVoiceManually}
            onShowOnboardingAgain={showOnboardingAgain}
            language={language}
            onSelectLanguage={selectLanguage}
            isPluginEnabled={isEnabled}
            setPluginEnabled={setEnabled}
            onClose={() => setSettingsOpen(false)}
          >
            <SettingsPluginsHost plugins={activePlugins} ctx={yukaiCtx} />
          </SettingsPanel>
        </div>
      )}

      <audio
        ref={(el) => { setAudioEl(el); audioElRef.current = el }}
        className="hidden"
      />
    </div>
      </PluginProviders>
    </YukaiContextProvider>
  )
}

