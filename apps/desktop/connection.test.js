const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { runInNewContext } = require('node:vm')

const main = readFileSync(path.join(__dirname, 'main.js'), 'utf8')
const overlay = 'https://yukai.app/overlay'

// Запускаем main.js с имитацией Electron, без сети и доступа к профилю пользователя.
async function start(override, isPackaged = true) {
  const handlers = new Map()
  const timers = new Set()
  const requests = []
  const files = []
  const reads = []
  const contents = new EventEmitter()
  contents.getURL = () => contents.url
  const win = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
    setAlwaysOnTop() {},
    setIgnoreMouseEvents(value) { win.ignoresClicks = value },
    loadURL(url) {
      contents.url = url
      return new Promise((resolve, reject) => requests.push({ url, reject }))
    },
    async loadFile(file) {
      files.push(path.basename(file))
      contents.url = 'file:///' + file
      contents.emit('did-finish-load')
    },
  })
  const electron = {
    app: { isPackaged, getPath: () => '.', on() {}, requestSingleInstanceLock: () => true, whenReady: async () => {} },
    ipcMain: { on() {}, handle: (key, fn) => handlers.set(key, fn), removeHandler: key => handlers.delete(key) },
    Menu: { setApplicationMenu() {} }, BrowserWindow: function () { return win },
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { height: 1080 } }) },
    globalShortcut: { register() {} },
  }
  const mocks = {
    electron, path,
    fs: { existsSync: () => false, readFileSync: file => reads.push(file) },
    'child_process': {}, 'uiohook-napi': {},
    'electron-updater': { autoUpdater: { on() {}, checkForUpdates: async () => {} } },
    './spotify': () => () => 'ok',
  }
  runInNewContext(main, {
    __dirname, URL, Buffer, require: id => mocks[id], process: { env: { YUKAI_APP_URL: override } },
    setTimeout(fn) { timers.add(fn); return fn }, clearTimeout: fn => timers.delete(fn),
    console: { error() {} },
  })
  await Promise.resolve()
  assert.deepEqual(reads, [])
  return { win, contents, requests, timers, files, handlers }
}

test('Electron загружает только прямой адрес, сохраняет local dev и явный staging', async () => {
  for (const [override, packaged, expected] of [
    [undefined, true, overlay],
    ['https://RU.yukai.app./', true, overlay],
    ['https://relay.yukai.app:443/', true, overlay],
    ['invalid', true, overlay],
    ['https://preview.example.org/', true, 'https://preview.example.org/overlay'],
    ['https://preview.example.org/', false, 'http://localhost:3000/overlay'],
  ]) {
    const { requests, handlers, contents, timers } = await start(override, packaged)
    assert.deepEqual(requests.map(r => r.url), [expected])
    assert.ok(!handlers.has('set-origin-pref') && !handlers.has('get-origin-pref'))
    contents.emit('did-finish-load')
    assert.equal(timers.size, 0)
  }
})

test('Таймаут показывает кликабельную страницу. Повтор не зависит от ошибки прошлой попытки', async () => {
  const { win, contents, timers, files, requests, handlers } = await start()
  contents.emit('did-fail-load', {}, -1, 'iframe', '', false)
  contents.emit('did-fail-load', {}, -3, 'abort', '', true)
  assert.deepEqual(files, [])
  const [timeout] = timers
  timeout()
  assert.equal(win.ignoresClicks, false)
  const retry = () => handlers.get('retry-load')({ sender: contents })
  retry()
  retry()
  requests[0].reject(Error('delayed failure'))
  await Promise.resolve()
  assert.deepEqual(files, ['fallback.html'])
  assert.deepEqual(requests.map(r => r.url), [overlay, overlay])
  contents.emit('did-finish-load')
  assert.equal(win.ignoresClicks, true)
  assert.equal(timers.size, 0)
})

test('Ошибки сети и HTTP завершают попытку, закрытие окна отменяет повтор', async () => {
  const { win, contents, handlers, files, requests, timers } = await start()
  contents.emit('did-fail-load', {}, -105, 'offline', overlay, true)
  requests[0].reject(Error('offline'))
  await Promise.resolve()
  assert.equal(timers.size, 0)
  handlers.get('retry-load')({ sender: contents })
  contents.emit('did-navigate', {}, overlay, 503)
  assert.deepEqual(files, ['fallback.html', 'fallback.html'])
  handlers.get('retry-load')({ sender: contents })
  win.emit('closed')
  assert.equal(timers.size, 0)
  assert.equal(handlers.has('retry-load'), false)
})

test('Spotify IPC доверяет только основному адресу и локальной разработке', async () => {
  for (const packaged of [true, false]) {
    const { contents, handlers } = await start(undefined, packaged)
    const invoke = (url, action = 'panel') => {
      contents.mainFrame = { url }
      return handlers.get('spotify')({ sender: contents, senderFrame: contents.mainFrame }, action)
    }
    assert.equal(invoke(overlay), 'ok')
    assert.equal(invoke(overlay, {}), undefined)
    assert.equal(invoke('https://ru.yukai.app/overlay'), undefined)
    assert.equal(invoke('https://preview.example.org/overlay'), undefined)
    assert.equal(invoke('http://localhost:3000/overlay', {}), packaged ? undefined : 'ok')
  }
})
