// Request validation (middleware/validate.js) and POST /api/auth/register with it wired.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { validateBody, strictNumber, REGISTER_SCHEMA } from '../src/middleware/validate.js'
import authRouter from '../src/routes/auth.js'
import { prisma } from './helpers.js'

const servers = []
after(async () => { servers.forEach(s => s.close()); await prisma.$disconnect() })

async function serve(app) {
  const s = await new Promise(r => { const srv = app.listen(0, '127.0.0.1', () => r(srv)) })
  servers.push(s)
  return `http://127.0.0.1:${s.address().port}`
}

const post = async (base, path, body) => {
  const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: res.status, body: await res.json() }
}

test('strictNumber: only real numbers or text that is entirely a number', () => {
  assert.equal(strictNumber(1500), 1500)
  assert.equal(strictNumber('1500'), 1500)
  assert.equal(strictNumber(' 2.5 '), 2.5)
  for (const bad of ['1500abc', '12abc', '', ' ', 'abc', [1500], [5], {}, true, null, undefined, Infinity, NaN, '1e3', '0x10']) {
    assert.equal(strictNumber(bad), null, `rejects ${JSON.stringify(bad)}`)
  }
})

test('number rule: "1500abc" and [5] are rejected with a plain message', async () => {
  const app = express(); app.use(express.json())
  app.post('/n', validateBody({ amount: { field: 'amount', type: 'number', required: true, label: 'Amount', min: 1 } }), (req, res) => res.json({ ok: true }))
  const base = await serve(app)
  for (const amount of ['1500abc', [5], 'abc']) {
    const r = await post(base, '/n', { amount })
    assert.equal(r.status, 400)
    assert.equal(r.body.error, 'Amount must be a number.')
  }
  assert.equal((await post(base, '/n', { amount: '1500' })).status, 200)
  assert.equal((await post(base, '/n', { amount: 0 })).body.error, 'Amount must be at least 1.')
})

test('validation never changes the body (passwords keep their spaces and tabs)', async () => {
  const app = express(); app.use(express.json())
  app.post('/r', validateBody(REGISTER_SCHEMA), (req, res) => res.json({ password: req.body.password }))
  const base = await serve(app)
  const r = await post(base, '/r', { email: 'a@b.co', password: '  my pass\t1 ' })
  assert.equal(r.status, 200)
  assert.equal(r.body.password, '  my pass\t1 ')
})

// ---- POST /api/auth/register through the real router and the test database ----
async function registerApp() {
  const app = express(); app.use(express.json())
  app.use('/api/auth', authRouter)
  return serve(app)
}
const uniq = () => `${process.pid}${Date.now()}${Math.random().toString(36).slice(2, 8)}`
const usersWithEmail = email => prisma.user.count({ where: { email } })

test('register: bad emails get 400 with a plain message and create no user', async () => {
  const base = await registerApp()
  const before = await prisma.user.count()
  const cases = [
    [`noat${uniq()}example.com`, 'Please enter a valid email address, like name@example.com.'],
    ['', 'Please enter your email address.'],
    [12345, 'Please enter a valid email address, like name@example.com.'],
    [['a@b.co'], 'Please enter a valid email address, like name@example.com.'],
    ['a'.repeat(250) + '@x.com', 'That email address is too long (254 characters at most).'],
    [`two@@${uniq()}.com`, 'Please enter a valid email address, like name@example.com.'],
    [`space ${uniq()}@x.com`, 'Please enter a valid email address, like name@example.com.']
  ]
  for (const [email, message] of cases) {
    const r = await post(base, '/api/auth/register', { email, password: 'abcd1234' })
    assert.equal(r.status, 400, `status for ${JSON.stringify(email).slice(0, 40)}`)
    assert.equal(r.body.error, message)
    assert.doesNotMatch(JSON.stringify(r.body), /prisma|invocation|Argument/i)
  }
  assert.equal(await prisma.user.count(), before, 'no user created')
})

test('register: a 73-byte password is refused; 8 and 72 bytes are accepted', async () => {
  const base = await registerApp()
  const tooLong = [['p'.repeat(73), '73 ASCII characters'], ['é'.repeat(36) + 'a', '37 characters but 73 bytes']]
  for (const [password, what] of tooLong) {
    const email = `pw73_${uniq()}@example.com`
    const r = await post(base, '/api/auth/register', { email, password })
    assert.equal(r.status, 400, what)
    assert.match(r.body.error, /^Password is too long: 72 bytes at most/)
    assert.equal(await usersWithEmail(email), 0)
  }
  const short = await post(base, '/api/auth/register', { email: `pw7_${uniq()}@example.com`, password: 'abc1234' })
  assert.equal(short.status, 400)
  assert.equal(short.body.error, 'Password must be at least 8 characters.')

  for (const password of ['abcd1234', 'p'.repeat(72), 'é'.repeat(36)]) {
    const email = `ok_${uniq()}@example.com`
    const r = await post(base, '/api/auth/register', { email, password, firstName: 'Ok' })
    assert.equal(r.status, 200, `${Buffer.byteLength(password)} bytes accepted`)
    assert.equal(r.body.success, true)
    assert.equal(await usersWithEmail(email), 1)
  }
})

test('register: names longer than 100 characters, or not text, are refused', async () => {
  const base = await registerApp()
  const email = `name_${uniq()}@example.com`
  const r = await post(base, '/api/auth/register', { email, password: 'abcd1234', firstName: 'x'.repeat(101) })
  assert.equal(r.status, 400)
  assert.equal(r.body.error, 'First name must be 100 characters or fewer.')
  const r2 = await post(base, '/api/auth/register', { email, password: 'abcd1234', lastName: { a: 1 } })
  assert.equal(r2.body.error, 'Last name must be text.')
  assert.equal(await usersWithEmail(email), 0)
})
