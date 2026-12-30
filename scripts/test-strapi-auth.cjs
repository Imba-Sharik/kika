// node scripts/test-strapi-auth.cjs — автономная проверка API на новой SQLite.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { once } = require('node:events')
const { cpSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { createRequire } = require('node:module')
const { basename, dirname, join } = require('node:path')

const backend = realpathSync(join(__dirname, '../apps/backend'))
const tmp = join(backend, '.tmp')

function runIsolated() {
  mkdirSync(tmp, { recursive: true })
  assert.equal(realpathSync(tmp), tmp)
  const dir = mkdtempSync(join(tmp, 'auth-'))
  try {
    // Не копируем .env, dist, загруженные файлы, рабочую БД и локальные настройки.
    for (const name of ['package.json', 'tsconfig.json', 'config', 'src', 'types', 'database']) {
      cpSync(join(backend, name), join(dir, name), {
        recursive: true,
        filter: file => !basename(file).startsWith('.env') && !lstatSync(file).isSymbolicLink(),
      })
    }
    mkdirSync(join(dir, 'public/uploads'), { recursive: true })
    writeFileSync(join(dir, 'config/plugins.ts'), `
      export default () => ({
        documentation: { enabled: false },
        cloud: { enabled: false },
        upload: { config: { provider: 'local' } },
      })
    `)

    // Отдельный процесс изолирует окружение и таймеры bootstrap. Даже при
    // process.exit внутри компилятора Strapi родитель удалит временную БД.
    const result = spawnSync(process.execPath, [__filename, '--probe'], {
      cwd: dir,
      stdio: 'inherit',
      timeout: 180_000,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
        NODE_ENV: 'production', STRAPI_TELEMETRY_DISABLED: 'true',
        HOST: '127.0.0.1', PORT: '0',
        DATABASE_CLIENT: 'sqlite', DATABASE_FILENAME: '.tmp/auth.db',
        APP_KEYS: [randomUUID(), randomUUID()].join(','),
        ADMIN_JWT_SECRET: randomUUID(), JWT_SECRET: randomUUID(),
        API_TOKEN_SALT: randomUUID(), TRANSFER_TOKEN_SALT: randomUUID(),
        ENCRYPTION_KEY: randomUUID(),
      },
    })
    if (result.error) throw result.error
    assert.equal(result.status, 0, 'Проверка авторизации Strapi не прошла')
  } finally {
    assert.equal(realpathSync(dir), dir)
    assert.equal(dirname(dir), tmp)
    assert.match(basename(dir), /^auth-[a-zA-Z0-9]{6}$/)
    rmSync(dir, { recursive: true, maxRetries: 3 })
  }
}

async function probe() {
  const dir = process.cwd()
  assert.equal(dirname(dir), tmp)
  assert.equal(process.env.DATABASE_CLIENT, 'sqlite')
  assert.equal(process.env.DATABASE_FILENAME, '.tmp/auth.db')
  const load = createRequire(join(dir, 'package.json'))
  const { compileStrapi, createStrapi } = load('@strapi/strapi')
  const ctx = await compileStrapi({ appDir: dir })
  const app = createStrapi({ ...ctx, serveAdminPanel: false, autoReload: false })
  await app.load()
  const server = createServer()
  try {
    assert.equal(app.config.get('database.connection.client'), 'sqlite')
    assert.equal(app.config.get('database.connection.connection.filename'), join(dir, '.tmp/auth.db'))
    await app.server.mount()
    server.on('request', app.server.app.callback())
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const api = `http://127.0.0.1:${server.address().port}/api`
    async function request(path, expected, { body, jwt } = {}) {
      const method = body ? 'POST' : 'GET'
      const res = await fetch(api + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: {
          ...(body && { 'Content-Type': 'application/json' }),
          ...(jwt && { Authorization: `Bearer ${jwt}` }),
        },
        body: JSON.stringify(body),
      })
      assert.ok(expected.includes(res.status),
        `${method} ${path} → ${res.status}, ожидалось ${expected.join(' или ')}`)
      return res.json()
    }

    await request('/me/quota', [401, 403])
    await request('/me/quota', [401, 403], { jwt: 'invalid' })
    await request('/users/me', [401, 403])
    await request('/auth/local', [400], { body: {} })
    const email = 'yukai-test@example.org'
    const password = randomUUID() + 'Aa1!'
    const user = await request('/auth/local/register', [200], {
      body: { email, password, username: 'yukaitest' },
    })
    assert.ok(user.jwt)
    await request('/auth/local', [400, 401], { body: { identifier: email, password: 'wrong' } })
    const { jwt } = await request('/auth/local', [200], { body: { identifier: email, password } })
    assert.ok(jwt)
    const profile = await request('/users/me?populate=role', [200], { jwt })
    assert.equal(profile.email, email)
    assert.equal(profile.id, user.user.id)
    const quota = await request('/me/quota', [200], { jwt })
    assert.equal(quota.tier, 'trial')
    assert.ok(quota.trialDaysLeft > 0)
    assert.equal(quota.spent, 0)
    assert.equal(quota.remaining, quota.limit)
  } finally {
    server.close()
    await app.destroy()
  }
}

if (process.argv[2] === '--probe') {
  probe().then(() => process.exit(0), error => {
    console.error(error)
    process.exit(1)
  })
} else {
  runIsolated()
  console.log('Strapi — регистрация, вход, профиль и квота проверены')
}
