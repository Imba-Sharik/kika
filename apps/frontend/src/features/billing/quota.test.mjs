import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createQuotaStore } from './quota.ts'

const api = 'https://example.test/api'
const empty = { quota: null, hadExpired402: false }
const paid = { tier: 'paid', subscriptionUntil: '2100-01-01T00:00:00Z' }

function setup(t) {
  globalThis.window = new EventTarget()
  t.after(() => { delete globalThis.window })
  t.mock.timers.enable({ apis: ['setInterval'] })
  const requests = []
  t.mock.method(globalThis, 'fetch', (url, { headers, signal }) => {
    const { promise, resolve } = Promise.withResolvers()
    requests.push({ url, headers, signal, reply: data => resolve(Response.json(data)) })
    return promise
  })
  return requests
}

test('Без сессии или JWT не опрашиваем квоту, в том числе после 402', async t => {
  const requests = setup(t)
  for (const jwt of [undefined, null, '', '  ']) {
    const store = createQuotaStore(jwt, true, api)
    const stop = store.subscribe(() => assert.fail('Нет данных для гостя'))
    await store.refresh()
    t.mock.timers.tick(60_000)
    window.dispatchEvent(new Event('billing:expired'))
    assert.deepEqual(store.getSnapshot(), empty)
    stop()
  }
  assert.equal(requests.length, 0)
})

test('Смена сессии отменяет запрос, сбрасывает блокировку и исключает поздний ответ', async t => {
  const requests = setup(t)
  const first = createQuotaStore('first', true, api)
  const stop = first.subscribe(() => {})
  assert.equal(requests[0].url, api + '/me/quota')
  assert.equal(requests[0].headers.Authorization, 'Bearer first')
  requests[0].reply({ tier: 'trial', trialDaysLeft: 2 })
  await setImmediate()
  window.dispatchEvent(new Event('billing:expired'))
  assert.equal(first.getSnapshot().hadExpired402, true)
  stop()
  assert.equal(requests[1].signal.aborted, true)
  assert.deepEqual(first.getSnapshot(), empty)

  const second = createQuotaStore('second', true, api)
  const stopSecond = second.subscribe(() => {})
  assert.deepEqual(second.getSnapshot(), empty)
  assert.equal(requests[2].headers.Authorization, 'Bearer second')
  requests[2].reply(paid)
  requests[1].reply({ tier: 'trial', trialDaysLeft: 0 })
  await setImmediate()
  assert.deepEqual(first.getSnapshot(), empty)
  assert.deepEqual(second.getSnapshot(), { quota: paid, hadExpired402: false })
  stopSecond()
  window.dispatchEvent(new Event('billing:expired'))
  t.mock.timers.tick(60_000)
  assert.equal(requests.length, 3)
})

test('При обновлении квоты используем только последний ответ, после оплаты снимаем блокировку', async t => {
  const requests = setup(t)
  const store = createQuotaStore('user', true, api)
  const stop = store.subscribe(() => {})
  t.mock.timers.tick(60_000)
  assert.equal(requests[0].signal.aborted, true)
  window.dispatchEvent(new Event('billing:expired'))
  assert.equal(requests[1].signal.aborted, true)
  requests[2].reply(paid)
  requests[1].reply({ tier: 'trial', trialDaysLeft: 0 })
  requests[0].reply({ tier: 'free' })
  await setImmediate()
  assert.deepEqual(store.getSnapshot(), { quota: paid, hadExpired402: false })
  stop()
})

test('Настройки запрашивают квоту один раз и не создают второй таймер', t => {
  const requests = setup(t)
  const store = createQuotaStore('user', false, api)
  const stop = store.subscribe(() => {})
  window.dispatchEvent(new Event('billing:expired'))
  t.mock.timers.tick(120_000)
  assert.equal(requests.length, 1)
  stop()
})
