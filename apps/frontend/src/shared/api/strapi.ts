import type { RequestConfig } from '@kubb/plugin-client/clients/axios'

// Авторизация, AI и файлы используют один бэкенд независимо от языка и адреса страницы.
export const STRAPI_URL = (
  process.env.STRAPI_URL?.trim() ||
  process.env.NEXT_PUBLIC_STRAPI_URL?.trim() ||
  (process.env.NODE_ENV === 'production' ? 'https://api.yukai.app' : 'http://localhost:1337')
).replace(/\/+$/, '')
export const STRAPI_API_URL = `${STRAPI_URL}/api`

/** Для Kubb-клиентов (axios) в application-коде */
export function strapiConfig(token?: string): Partial<RequestConfig> {
  return {
    baseURL: STRAPI_API_URL,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }
}
