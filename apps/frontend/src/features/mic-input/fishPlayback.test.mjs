import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fishPlayback } from './fishPlayback.ts'

function setup() {
  const changes = []
  const playback = fishPlayback(level => changes.push(level))
  playback.sample(0, 0, 'listening')
  playback.sample(160, 0, 'thinking')
  return { playback, changes }
}

test('новая фраза во время ожидания ответа, восстановление до озвучки', () => {
  const { playback, changes } = setup()
  playback.sample(180, 0.08, 'thinking')
  playback.sample(250, 0.08, 'thinking')
  assert.deepEqual(changes, [0])
  playback.interim(400)
  playback.sample(800, 0, 'speaking')
  assert.deepEqual(changes, [0])
  playback.finish(false)
  assert.deepEqual(changes, [0, 1])
})

test('локальная команда блокирует запоздавший ответ Fish до следующей реплики', () => {
  const { playback, changes } = setup()
  playback.finish(true)
  playback.sample(5000, 0, 'speaking')
  playback.interim(5100)
  assert.deepEqual(changes, [0])
  playback.finish(false)
  assert.deepEqual(changes, [0, 1])
})

test('короткий шум и эхо не обрывают ответ, забытый черновик не блокирует звук', () => {
  const { playback, changes } = setup()
  playback.sample(180, 0.09, 'thinking')
  playback.sample(200, 0, 'thinking')
  playback.sample(400, 0.09, 'speaking')
  playback.sample(600, 0.09, 'speaking')
  assert.deepEqual(changes, [])
  playback.interim(700)
  playback.sample(3000, 0, 'listening')
  assert.deepEqual(changes, [0, 1])
})
