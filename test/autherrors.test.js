// POST /api/auth/register and /login: only known messages reach the caller.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import authRouter from '../src/routes/auth.js'
import { prisma } from './helpers.js'

const servers = []
after(async () => { servers.forEach(s => s.close()); await prisma.$disconnect() })

async function serve() {
  const app = express(); app.use(express.json())
  app.use('/api/auth', authRouter)
  const s = await new Promise(r => { const srv = app.listen(0, '127.0.0.1', () => r(srv)) })
  servers.push(s)
  return `http://127.0.0.1:${s.address().port}`
}
const post = async (base, path, body) => {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: res.status, body: await res.json() }
}
const uniq = () => `${process.pid}${Date.now()}${Math.random().toString(36).slice(2, 8)}`

/** Run fn while capturing console.error lines. */
async function capturingErrors(fn) {
  const lines = []
  const orig = console.error
  console.error = (...a) => lines.push(a.join(' '))
  try { return { result: await fn(), lines } } finally { console.error = orig }
}

test('known messages still reach the caller: duplicate email, wrong password', async () => {
  const base = await serve()
  const email = `dup_${uniq()}@example.com`
  assert.equal((await post(base, '/api/auth/register', { email, password: 'abcd1234' })).status, 200)
  const dup = await post(base, '/api/auth/register', { email, password: 'abcd1234' })
  assert.deepEqual([dup.status, dup.body.error], [400, 'Email already registered'])
  const wrong = await post(base, '/api/auth/login', { email, password: 'wrong-password' })
  assert.deepEqual([wrong.status, wrong.body.error], [401, 'Invalid credentials'])
  const right = await post(base, '/api/auth/login', { email, password: 'abcd1234' })
  assert.equal(right.status, 200)
})

test('an unexpected error (Postgres rejects a NUL byte in the email on login) gets a plain 500, not the raw error', async () => {
  const base = await serve()
  // A number as the email no longer reaches Prisma (LOGIN_SCHEMA), so use text Postgres refuses.
  const { result: r, lines } = await capturingErrors(() => post(base, '/api/auth/login', { email: 'nul\u0000987654321@example.com', password: 'abcd1234' }))
  assert.equal(r.status, 500)
  assert.deepEqual(r.body, { error: 'Something went wrong on our side. Please try again in a minute.' })
  // The log says what failed, but not the value that was sent.
  const line = lines.find(l => l.includes('POST /api/auth/login failed'))
  assert.ok(line, 'failure is logged')
  assert.doesNotMatch(line, /987654321/)
  assert.doesNotMatch(line, /\n/)
})

test('login: an object as the email (operator injection) never reaches the database', async () => {
  const base = await serve()
  const email = `inj_${uniq()}@example.com`
  assert.equal((await post(base, '/api/auth/register', { email, password: 'abcd1234' })).status, 200)
  // Before the fix, { contains: <part of the email> } matched this user and the right password logged in.
  for (const probe of [{ contains: email.slice(0, 12) }, { startsWith: 'inj_' }, { not: '' }, ['x'], 12345, true]) {
    const r = await post(base, '/api/auth/login', { email: probe, password: 'abcd1234' })
    assert.deepEqual([r.status, r.body.error], [400, 'Email and password must be text.'], JSON.stringify(probe))
  }
  const pw = await post(base, '/api/auth/login', { email, password: { not: '' } })
  assert.deepEqual([pw.status, pw.body.error], [400, 'Email and password must be text.'])
  const missing = await post(base, '/api/auth/login', { email })
  assert.deepEqual([missing.status, missing.body.error], [400, 'Email and password required'])
  // A real login still works.
  assert.equal((await post(base, '/api/auth/login', { email, password: 'abcd1234' })).status, 200)
})

test('loginUser itself refuses anything but text (second line of defence)', async () => {
  const { loginUser } = await import('../src/services/auth.js')
  await assert.rejects(() => loginUser({ contains: '@' }, 'abcd1234'), /Invalid credentials/)
  await assert.rejects(() => loginUser('a@b.co', { not: '' }), /Invalid credentials/)
})

test('register: nothing in any error response comes from Prisma', async () => {
  const base = await serve()
  for (const body of [{ email: 12345, password: 'abcd1234' }, { email: `ok_${uniq()}@example.com`, password: 5 }]) {
    const r = await post(base, '/api/auth/register', body)
    assert.equal(r.status, 400)
    assert.doesNotMatch(JSON.stringify(r.body), /prisma|invocation|Argument|at \w/i)
  }
})

test('registration logs the user id, never the email address', async () => {
  const base = await serve()
  const email = `logcheck_${uniq()}@example.com`
  const lines = []
  const orig = console.log
  console.log = (...a) => { lines.push(a.join(' ')); orig(...a) }
  let r
  try { r = await post(base, '/api/auth/register', { email, password: 'abcd1234' }) } finally { console.log = orig }
  assert.equal(r.status, 200)
  assert.ok(lines.some(l => l.includes(`User registered: ${r.body.user.id}`)), 'id is logged')
  assert.ok(!lines.some(l => l.includes(email) || l.includes(email.split('@')[0])), 'email is not logged')
})
