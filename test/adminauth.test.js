// Admin auth: header only, timing-safe, rate-limited, plain 500s, key never logged.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import express from 'express'
import { createAdminAuth, safeEqual, MAX_FAILURES, WINDOW_MS } from '../src/middleware/adminauth.js'
import { prisma } from './helpers.js'

const KEY = 'test-admin-key-7f3a91'

function harness({ key = KEY } = {}) {
  const clock = { t: 1_000_000 }
  const logs = []
  const auth = createAdminAuth({ getKey: () => key, now: () => clock.t, log: m => logs.push(m) })
  const call = ({ header, query = {}, ip = '10.0.0.1' } = {}) => {
    const out = { status: 200, body: null, headers: {}, next: false }
    const req = { ip, query, headers: header === undefined ? {} : { 'x-api-key': header } }
    const res = {
      status(s) { out.status = s; return this },
      json(b) { out.body = b; return this },
      set(k, v) { out.headers[k] = v; return this }
    }
    auth(req, res, () => { out.next = true })
    return out
  }
  return { call, clock, logs }
}

// ---------------- the check itself ----------------

test('right key in the x-api-key header: allowed', () => {
  assert.equal(harness().call({ header: KEY }).next, true)
})

test('wrong key or no key: 401', () => {
  const h = harness()
  assert.equal(h.call({ header: 'nope' }).status, 401)
  assert.equal(h.call({}).status, 401)
})

test('key in the URL (?api_key=) is refused, even when it is the right key', () => {
  const r = harness().call({ query: { api_key: KEY } })
  assert.equal(r.next, false)
  assert.equal(r.status, 401)
  assert.match(r.body.error, /x-api-key header/)
})

test('ADMIN_API_KEY not set: everything refused (an empty header cannot match)', () => {
  const h = harness({ key: undefined })
  assert.equal(h.call({ header: '' }).status, 401)
  assert.equal(h.call({ header: 'undefined' }).status, 401)
})

test('timing-safe comparison works for any lengths and never throws', () => {
  assert.equal(safeEqual(KEY, KEY), true)
  assert.equal(safeEqual(KEY, KEY + 'x'), false)
  assert.equal(safeEqual('', KEY), false)
  assert.equal(safeEqual('a'.repeat(10_000), KEY), false)
})

test(`rate limit: after ${MAX_FAILURES} failures even the right key gets 429, until the window passes`, () => {
  const h = harness()
  for (let i = 0; i < MAX_FAILURES; i++) assert.equal(h.call({ header: `guess-${i}` }).status, 401)
  const locked = h.call({ header: KEY })
  assert.equal(locked.status, 429)
  assert.equal(locked.next, false)
  assert.ok(Number(locked.headers['Retry-After']) > 0)
  assert.equal(h.call({ header: KEY, ip: '10.0.0.2' }).next, true, 'other addresses are not locked')
  h.clock.t += WINDOW_MS + 1
  assert.equal(h.call({ header: KEY }).next, true, 'unlocked after the window')
})

test('URL-key attempts count toward the limit too', () => {
  const h = harness()
  for (let i = 0; i < MAX_FAILURES; i++) h.call({ query: { api_key: `g${i}` } })
  assert.equal(h.call({ header: KEY }).status, 429)
})

test('the key, and whatever a caller sent as a key, never appears in the logs', () => {
  const h = harness()
  h.call({ header: 'guess-SECRET-123' })
  h.call({ query: { api_key: 'url-SECRET-456' } })
  h.call({ header: KEY })
  assert.ok(h.logs.length >= 2)
  for (const line of h.logs) {
    assert.doesNotMatch(line, /SECRET|test-admin-key/)
  }
})

// ---------------- through the real admin router ----------------

let server, base
before(async () => {
  process.env.ADMIN_API_KEY = KEY
  const { default: adminRouter } = await import('../src/routes/admin.js')
  const app = express()
  app.use(express.json())
  app.use('/api/admin', adminRouter)
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r) })
  base = `http://127.0.0.1:${server.address().port}/api/admin`
})
after(async () => { server?.close(); await prisma.$disconnect() })

test('router: header key works, URL key is refused', async () => {
  assert.equal((await fetch(`${base}/stats`, { headers: { 'x-api-key': KEY } })).status, 200)
  assert.equal((await fetch(`${base}/stats?api_key=${KEY}`)).status, 401)
})

test('router: a failing route returns a plain reason, not the raw error', async () => {
  const errors = []
  const orig = console.error
  console.error = (...a) => errors.push(a.join(' '))
  let res, body
  try {
    // A user id that does not exist: the ledger write fails inside the route.
    res = await fetch(`${base}/users/no-such-user/credit`, {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 100, reason: 'test' })
    })
    body = await res.json()
  } finally { console.error = orig }
  assert.equal(res.status, 500)
  assert.equal(body.error, 'Something went wrong on our side. The details are in the server log.')
  assert.ok(errors.some(l => l.includes('POST /api/admin/users/:userId/credit failed')), 'detail is logged')
})

test('no admin or keys route sends err.message back to the caller', () => {
  for (const f of ['src/routes/admin.js', 'src/routes/keys.js']) {
    assert.doesNotMatch(readFileSync(f, 'utf8'), /json\(\{[^}]*err\.message/, f)
  }
})
