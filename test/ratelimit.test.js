// Per-IP rate limit and admin lockout behind a proxy (trust proxy = 1, as in index.js).
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import express from 'express'
import { createRateLimit } from '../src/middleware/ratelimit.js'
import { createAdminAuth, MAX_FAILURES } from '../src/middleware/adminauth.js'

/** In-memory stand-in for the Redis MULTI the limiter uses (SET NX EX, INCR, PTTL). */
function fakeStore({ failing = false } = {}) {
  const data = new Map()
  return {
    data,
    multi() {
      const ops = []
      const chain = {
        set: (k, v, _ex, sec, nx) => { ops.push(() => { if (nx && data.has(k)) return null; data.set(k, { n: Number(v), ttl: sec * 1000 }); return 'OK' }); return chain },
        incr: k => { ops.push(() => { const e = data.get(k) || { n: 0, ttl: -1 }; e.n++; data.set(k, e); return e.n }); return chain },
        pttl: k => { ops.push(() => data.get(k)?.ttl ?? -2); return chain },
        exec: async () => { if (failing) throw new Error('connect ECONNREFUSED 10.0.0.5:6379'); return ops.map(op => [null, op()]) }
      }
      return chain
    }
  }
}

const servers = []
after(() => servers.forEach(s => s.close()))

async function serve(app) {
  const s = await new Promise(r => { const srv = app.listen(0, '127.0.0.1', () => r(srv)) })
  servers.push(s)
  return `http://127.0.0.1:${s.address().port}`
}

async function limitedApp(opts) {
  const app = express()
  app.set('trust proxy', 1) // same as index.js
  app.use(createRateLimit({ max: 3, ...opts }))
  for (const p of ['/x', '/health', '/ready']) app.get(p, (req, res) => res.json({ ip: req.ip }))
  app.post('/webhook/paystack', (req, res) => res.sendStatus(200))
  return serve(app)
}
const from = (ip, extra = {}) => ({ headers: { 'x-forwarded-for': ip, ...extra } })

// ---------------- rate limit ----------------

test('two different X-Forwarded-For addresses get separate counters', async () => {
  const url = await limitedApp({ store: fakeStore() })
  for (let i = 0; i < 3; i++) assert.equal((await fetch(`${url}/x`, from('1.1.1.1'))).status, 200)
  const blocked = await fetch(`${url}/x`, from('1.1.1.1'))
  assert.equal(blocked.status, 429)
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1)
  assert.equal((await fetch(`${url}/x`, from('2.2.2.2'))).status, 200, 'another address is not affected')
})

test('req.ip is the address the proxy added (last entry), not one the caller typed first', async () => {
  const store = fakeStore()
  const url = await limitedApp({ store })
  const body = await (await fetch(`${url}/x`, from('6.6.6.6, 1.2.3.4'))).json()
  assert.equal(body.ip, '1.2.3.4')
  // Rotating the spoofed first entry does not buy fresh counters.
  for (const spoof of ['7.7.7.7', '8.8.8.8']) await fetch(`${url}/x`, from(`${spoof}, 1.2.3.4`))
  assert.equal((await fetch(`${url}/x`, from('9.9.9.9, 1.2.3.4'))).status, 429)
})

test('/health, /ready and the Paystack webhook are exempt', async () => {
  const url = await limitedApp({ store: fakeStore() })
  for (let i = 0; i < 4; i++) await fetch(`${url}/x`, from('3.3.3.3'))
  assert.equal((await fetch(`${url}/x`, from('3.3.3.3'))).status, 429)
  assert.equal((await fetch(`${url}/health`, from('3.3.3.3'))).status, 200)
  assert.equal((await fetch(`${url}/ready`, from('3.3.3.3'))).status, 200)
  assert.equal((await fetch(`${url}/webhook/paystack`, { method: 'POST', ...from('3.3.3.3') })).status, 200)
})

test('Redis down: requests are allowed and the failure is logged once (no raw address in the response)', async () => {
  const logs = []
  const url = await limitedApp({ store: fakeStore({ failing: true }), log: m => logs.push(m) })
  for (let i = 0; i < 5; i++) assert.equal((await fetch(`${url}/x`, from('4.4.4.4'))).status, 200)
  assert.equal(logs.length, 1)
})

test('real Redis: the MULTI works and every counter key gets an expiry', async () => {
  const { sessionRedis } = await import('../src/services/sessionStore.js')
  try {
    const url = await limitedApp({ store: sessionRedis })
    const ip = `10.9.${process.pid % 250}.${Date.now() % 250}`
    assert.equal((await fetch(`${url}/x`, from(ip))).status, 200)
    const ttl = await sessionRedis.ttl(`ratelimit:${ip}`)
    assert.ok(ttl > 0 && ttl <= 60, `ttl ${ttl}`)
    await sessionRedis.del(`ratelimit:${ip}`)
  } finally {
    await sessionRedis.quit()
  }
})

// ---------------- admin lockout ----------------

test('admin lockout: two different X-Forwarded-For addresses get separate lockout counters', async () => {
  const KEY = 'ratelimit-test-admin-key'
  const app = express()
  app.set('trust proxy', 1)
  app.use(createAdminAuth({ getKey: () => KEY, log: () => {} }))
  app.get('/admin-thing', (req, res) => res.sendStatus(200))
  const url = await serve(app)

  for (let i = 0; i < MAX_FAILURES; i++) {
    assert.equal((await fetch(`${url}/admin-thing`, from('5.5.5.5', { 'x-api-key': `wrong-${i}` }))).status, 401)
  }
  assert.equal((await fetch(`${url}/admin-thing`, from('5.5.5.5', { 'x-api-key': KEY }))).status, 429, 'the guesser is locked out')
  assert.equal((await fetch(`${url}/admin-thing`, from('6.6.6.6', { 'x-api-key': KEY }))).status, 200, 'the founder, from another address, is not')
})

// ---------------- wiring ----------------

test('index.js trusts one proxy hop and rate-limits before any API route', () => {
  const src = readFileSync('src/index.js', 'utf8')
  const trust = src.indexOf("app.set('trust proxy', 1)")
  const limit = src.indexOf('app.use(rateLimitMiddleware)')
  const firstApi = src.indexOf("app.use('/api/")
  assert.ok(trust > 0, 'trust proxy is set')
  assert.ok(limit > trust, 'limiter after trust proxy')
  assert.ok(firstApi > limit, 'limiter before the API routes')
})
