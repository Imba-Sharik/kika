export type QuotaResponse = {
  spent: number
  limit: number
  remaining: number
  percentage: number
  resetsAt: string
  tier: 'trial' | 'free' | 'paid'
  trialDaysLeft: number | null
  subscriptionUntil: string | null
}

type Snapshot = { quota: QuotaResponse | null; hadExpired402: boolean }
const empty: Snapshot = { quota: null, hadExpired402: false }

// Один экземпляр на JWT. При смене аккаунта новый снимок сразу пуст,
// даже если ответ предыдущего пользователя ещё в пути.
export function createQuotaStore(jwt: string | undefined, poll: boolean, apiUrl: string) {
  const token = jwt?.trim()
  let snapshot = empty
  let pending: AbortController | undefined
  const listeners = new Set<() => void>()
  let interval: ReturnType<typeof setInterval> | undefined

  function publish(next: Snapshot) {
    snapshot = next
    listeners.forEach(fn => fn())
  }

  async function refresh() {
    if (!token || !listeners.size) return
    pending?.abort()
    const controller = new AbortController()
    pending = controller
    try {
      // Используем JWT этой сессии без повторного чтения сессии во время запроса.
      const response = await fetch(`${apiUrl}/me/quota`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
        signal: controller.signal,
      })
      if (!response.ok) return
      const quota: QuotaResponse = await response.json()
      if (controller.signal.aborted) return
      const active = (quota.tier === 'trial' && (quota.trialDaysLeft ?? 0) > 0)
        || (quota.tier === 'paid' && quota.subscriptionUntil && Date.parse(quota.subscriptionUntil) > Date.now())
      publish({ quota, hadExpired402: !active && snapshot.hadExpired402 })
    } catch {
      // При обрыве сети сохраняем последний ответ текущей сессии.
    }
  }

  function onExpire() {
    publish({ ...snapshot, hadExpired402: true })
    void refresh()
  }

  function subscribe(listener: () => void) {
    if (!token) return () => {}
    listeners.add(listener)
    if (listeners.size === 1) {
      void refresh()
      if (poll) {
        interval = setInterval(refresh, 60_000)
        window.addEventListener('billing:expired', onExpire)
      }
    }
    return () => {
      listeners.delete(listener)
      if (listeners.size) return
      pending?.abort()
      clearInterval(interval)
      if (poll) window.removeEventListener('billing:expired', onExpire)
      snapshot = empty
    }
  }

  return { subscribe, getSnapshot: () => snapshot, refresh }
}
