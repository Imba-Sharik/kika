import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { authorizeWithStrapi } from './model/authorizeWithStrapi.ts'
import { loginErrorKey } from './model/loginErrorKey.ts'

const api = 'https://test.invalid/api'
const credentials = { identifier: 'test@example.org', password: 'local test' }
const login = { jwt: 'test-token', user: { id: 42, username: 'test', email: credentials.identifier } }

test('Только отказ в проверке данных входа показывает ошибку пароля', async t => {
  const request = t.mock.method(globalThis, 'fetch')
  for (const [status, name, expected] of [
    [400, 'ValidationError', 'credentials'],
    [400, 'ApplicationError', 'unavailable'],
    [401, 'UnauthorizedError', 'credentials'],
    [403, 'ForbiddenError', 'unavailable'],
    [429, 'RateLimitError', 'rateLimited'],
    [500, 'InternalServerError', 'unavailable'],
  ]) {
    request.mock.mockImplementation(async () =>
      Response.json({ error: { name, message: 'Internal details' } }, { status }))
    assert.equal(await authorizeWithStrapi(api, credentials), expected)
  }
})

test('Сбой связи, HTML и неполный ответ Strapi не создают сессию', async t => {
  const request = t.mock.method(globalThis, 'fetch')
  for (const response of [
    async () => { throw new TypeError('fetch failed') },
    async () => new Response('<html>error</html>', { status: 400 }),
    async () => Response.json({ user: login.user }),
    async () => Response.json({ jwt: login.jwt }),
  ]) {
    request.mock.mockImplementation(response)
    assert.equal(await authorizeWithStrapi(api, credentials), 'unavailable')
  }
})

test('Сессию выдаём только после проверки профиля того же пользователя', async t => {
  const request = t.mock.method(globalThis, 'fetch')
  for (const status of [400, 401, 403, 429, 500]) {
    request.mock.mockImplementation(async url => url === api + '/auth/local'
      ? Response.json(login)
      : Response.json({}, { status }))
    assert.equal(await authorizeWithStrapi(api, credentials), status === 429 ? 'rateLimited' : 'unavailable')
  }
  for (const profile of [{}, { id: 1 }, { id: 42 }, { id: 42, role: { type: 'manager' } }]) {
    request.mock.mockImplementation(async url =>
      Response.json(url === api + '/auth/local' ? login : profile))
    const result = await authorizeWithStrapi(api, credentials)
    if (profile.id !== 42) {
      assert.equal(result, 'unavailable')
      continue
    }
    assert.equal(result.id, '42')
    assert.equal(result.strapiJwt, login.jwt)
    assert.equal(result.role, profile.role?.type ?? 'authenticated')
    const [url, options] = request.mock.calls.at(-1).arguments
    assert.equal(url, api + '/users/me?populate=role')
    assert.equal(options.headers.Authorization, 'Bearer ' + login.jwt)
  }
})

test('Auth.js может вернуть HTTP 200 с кодом отказа. Тексты есть во всех локалях', () => {
  const error = { ok: true, status: 200, error: 'CredentialsSignin' }
  assert.equal(loginErrorKey({ ok: true }), null)
  assert.equal(loginErrorKey({ ...error, code: 'credentials' }), 'error.invalid')
  assert.equal(loginErrorKey({ ...error, code: 'rateLimited' }), 'error.rateLimited')
  for (const failure of [undefined, { ok: false }, { error: 'Configuration' },
    { ...error, code: 'unknown' }, { ...error, code: 'unavailable' }]) {
    assert.equal(loginErrorKey(failure), 'error.unavailable')
  }
  for (const locale of ['de', 'en', 'es', 'fr', 'ja', 'ko', 'pt', 'ru', 'zh']) {
    const file = new URL('../../../messages/' + locale + '.json', import.meta.url)
    const keys = JSON.parse(readFileSync(file, 'utf8')).login.error
    for (const key of ['invalid', 'unavailable', 'rateLimited']) assert.ok(keys[key]?.trim(), locale)
  }
})
