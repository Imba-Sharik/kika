import test from 'node:test'
import assert from 'node:assert/strict'
import { isNetworkError } from './networkError.ts'

test('Один API для SSR, браузера и старых настроек, отдельный адрес для разработки', async t => {
  const before = process.env
  t.after(() => {
    process.env = before
    delete globalThis.window
  })
  process.env = { NODE_ENV: 'production', NEXT_PUBLIC_AI_RELAY_URL: 'https://unused.example/api' }
  const direct = 'https://api.yukai.app'
  for (const host of [undefined, 'yukai.app', 'ru.yukai.app']) {
    if (host) globalThis.window = { location: { hostname: host } }
    const api = await import('./strapi.ts?host=' + host)
    assert.equal(api.STRAPI_URL, direct)
    assert.equal(api.STRAPI_API_URL, direct + '/api')
    assert.equal(api.strapiConfig().baseURL, direct + '/api')
  }

  process.env.NODE_ENV = 'development'
  assert.equal((await import('./strapi.ts?dev')).STRAPI_API_URL, 'http://localhost:1337/api')
  process.env.NEXT_PUBLIC_STRAPI_URL = 'https://preview.example/'
  assert.equal((await import('./strapi.ts?public')).STRAPI_API_URL, 'https://preview.example/api')
  process.env.STRAPI_URL = 'http://localhost:1338'
  assert.equal((await import('./strapi.ts?server')).STRAPI_API_URL, 'http://localhost:1338/api')
})

test('Подсказка о VPN появляется только при сетевом сбое', () => {
  for (const message of ['Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.']) {
    assert.ok(isNetworkError(new TypeError(message)))
    assert.ok(isNetworkError(message))
  }
  for (const error of [null, 'CredentialsSignin', 'NotAllowedError', 'HTTP 401', 'HTTP 429', new Error('AbortError')]) {
    assert.equal(isNetworkError(error), false)
  }
})
