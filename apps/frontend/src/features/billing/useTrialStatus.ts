'use client'

import { useMemo, useSyncExternalStore } from 'react'
import { STRAPI_API_URL } from '@/shared/api/strapi'
import { createQuotaStore, type QuotaResponse } from './quota'

export type { QuotaResponse } from './quota'

/**
 * Стейт subscription/trial для UI:
 *   - 'ok'         — подписка активна или trial >= 3 дней (ничего не показываем)
 *   - 'warning'    — trial: 1-2 дня осталось (жёлтая баббл, dismissable)
 *   - 'last-day'   — trial: < 1 дня (та же, но настойчивее)
 *   - 'expired'    — trial закончился (красная блокирующая)
 *   - 'paid-expired' — подписка истекла (красная блокирующая)
 */
export type TrialStatus = 'ok' | 'warning' | 'last-day' | 'expired' | 'paid-expired'

function computeStatus(q: QuotaResponse | null, hadExpired402: boolean): TrialStatus {
  if (!q) return 'ok'
  if (hadExpired402 && q.tier === 'trial') return 'expired'
  if (hadExpired402 && q.tier === 'paid') return 'paid-expired'

  if (q.tier === 'paid') {
    if (q.subscriptionUntil && new Date(q.subscriptionUntil).getTime() < Date.now()) {
      return 'paid-expired'
    }
    return 'ok'
  }
  if (q.tier === 'free') return 'ok'

  // tier === 'trial'
  if (q.trialDaysLeft === null) return 'ok'
  if (q.trialDaysLeft <= 0) return 'expired'
  if (q.trialDaysLeft <= 1) return 'last-day'
  if (q.trialDaysLeft <= 2) return 'warning'
  return 'ok'
}

export function useTrialStatus(jwt: string | undefined, { poll = true } = {}) {
  const store = useMemo(() => createQuotaStore(jwt, poll, STRAPI_API_URL), [jwt, poll])
  const { quota, hadExpired402 } = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const status = computeStatus(quota, hadExpired402)

  return {
    quota,
    status,
    refresh: store.refresh,
    isBlocked: status === 'expired' || status === 'paid-expired',
  }
}
