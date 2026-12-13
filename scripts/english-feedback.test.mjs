import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { compileFunction } from 'node:vm'
import { vocabularyTurn } from '../apps/frontend/src/features/english/vocabularyTurn.ts'

// Загружаем исходный контроллер без запуска Strapi и без сборки на диске.
const file = new URL('../apps/backend/src/api/chat/controllers/chat.ts', import.meta.url)
const require = createRequire(file)
const ts = require('typescript')
const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})
const load = compileFunction(outputText, ['require', 'exports'])

test('ASK → /chat → AI SDK → ASK. Проверяем формат, обработку ошибок и учёт расхода без сети', async t => {
  const network = t.mock.method(globalThis, 'fetch', async () => { throw Error('Сеть отключена') })
  const calls = []
  const usage = []
  let text
  // Подменяем транспорт OpenAI и запись в БД. Схема и разбор ответа остаются настоящими.
  const openai = require('@ai-sdk/openai').createOpenAI({
    apiKey: 'offline-test',
    async fetch(_url, init) {
      const request = JSON.parse(init.body)
      calls.push(request)
      return Response.json({
        id: 'resp_test', model: request.model, created_at: 1755555555,
        output: [{ type: 'message', id: 'msg_test', role: 'assistant',
          content: [{ type: 'output_text', text, annotations: [] }] }],
        usage: { input_tokens: 25, output_tokens: 10 },
      })
    },
  })
  const controller = {}
  load(id => {
    if (id === '@ai-sdk/openai') return { openai }
    if (id === '../../../utils/log-usage') return { ...require(id + '.ts'), logUsage: entry => usage.push(entry) }
    return require(id.startsWith('.') ? id + '.ts' : id)
  }, controller)

  const answer = 'Мужчина либо человек.'
  const turn = vocabularyTurn({ mode: 'ask', word: 'man' }, answer,
    { word: 'man', translation: 'мужчина', picture: true })
  async function check(output) {
    text = output
    const body = { englishFeedback: true, system: turn.check, messages: [{ role: 'user', content: answer }] }
    const ctx = { state: { user: { id: 42 } }, request: { body } }
    await controller.default.stream(ctx)
    return ctx
  }
  const valid = { verdict: 'correct', feedback: 'Оба варианта подходят!' }
  // Пока предыдущий /chat ещё обслуживает потоковые ответы, схема задаётся в промпте.
  assert.match(turn.check, /только JSON.*verdict.*feedback/)
  assert.match(turn.resolve(JSON.stringify(valid)), /^\[correct: man\]/)
  assert.doesNotMatch(turn.resolve(''), /\[(correct|wrong|hint|tr):/)
  const ok = await check(JSON.stringify(valid))
  assert.deepEqual(ok.body, valid)
  assert.match(turn.resolve(JSON.stringify(ok.body)), /^\[correct: man\] Оба варианта подходят!/)
  assert.equal(calls[0].text.format.type, 'json_schema')
  assert.equal(calls[0].text.format.strict, true)
  assert.equal(calls[0].store, false)
  assert.equal(calls[0].tools, undefined)

  for (const invalid of ['bad JSON', '{"verdict":"unknown","feedback":"OK"}', '{"verdict":"correct","feedback":"[delete: man]"}']) {
    const failure = await check(invalid)
    assert.equal(failure.status, 502)
    assert.equal(failure.body.verdict, undefined)
  }
  assert.equal(network.mock.callCount(), 0)
  assert.equal(calls.length, 4)
  assert.equal(usage.length, calls.length)
  for (const entry of usage) {
    assert.deepEqual([entry.userId, entry.tokensIn, entry.tokensOut], [42, 25, 10])
    assert.deepEqual(entry.meta, { englishFeedback: true, useTools: false })
  }
})
