// Tier 1 scope gate (src/config/scope.js): with LATER_TIER_FEATURES_ENABLED unset, later-tier
// routes answer 404, later-tier bot commands are refused, and inference queue jobs never run.
// Tier 1 surfaces (admin, Paystack webhook, the Telegram GPU flow) are not affected.
import test, { after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LATER_TIER_FLAG, laterTiersEnabled, LATER_TIER_API_PATHS, laterTierGate, NOT_AVAILABLE_HTTP,
  LATER_TIER_COMMANDS, laterTierBotGate, NOT_AVAILABLE_BOT, commandName, isLaterTierQueueJob, QUEUE_JOB_NAMES
} from '../src/config/scope.js'
import authRouter from '../src/routes/auth.js'
import userRouter from '../src/routes/user.js'
import walletRouter from '../src/routes/wallet.js'
import notificationsRouter from '../src/routes/notification.js'
import growthRouter from '../src/routes/growth.js'
import coursesRouter from '../src/routes/courses.js'
import inferenceRouter from '../src/routes/inference.js'
import smeInferenceRouter from '../src/routes/smeInference.js'
import apiV1Router from '../src/routes/apiV1.js'
import adminRouter from '../src/routes/admin.js'
import paystackRouter, { captureRawBody } from '../src/routes/paystack.js'
import { prisma } from './helpers.js'

const servers = []
after(async () => { servers.forEach(s => s.close()); await prisma.$disconnect() })
afterEach(() => { delete process.env[LATER_TIER_FLAG] })

// The same order as src/index.js: the gate in front of the routers it covers.
async function serve() {
  const app = express()
  app.use(express.json({ verify: captureRawBody }))
  app.use(LATER_TIER_API_PATHS, laterTierGate)
  app.use('/api/inference', inferenceRouter)
  app.use('/api/admin', adminRouter)
  app.use('/api/sme', smeInferenceRouter)
  app.use('/api/v1', apiV1Router)
  app.use('/api/auth', authRouter)
  app.use('/api/user', userRouter)
  app.use('/api/courses', coursesRouter)
  app.use('/api/growth', growthRouter)
  app.use('/api/notifications', notificationsRouter)
  app.use('/webhook', paystackRouter)
  app.use('/api/wallet', walletRouter)
  const s = await new Promise(r => { const srv = app.listen(0, '127.0.0.1', () => r(srv)) })
  servers.push(s)
  return `http://127.0.0.1:${s.address().port}`
}
const call = async (base, method, path, body, headers = {}) => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: await res.json().catch(() => null) }
}

test('the flag is on only for exactly "true"', () => {
  for (const v of [undefined, '', 'false', 'TRUE', 'True', '1', 'yes', ' true']) {
    assert.equal(laterTiersEnabled({ [LATER_TIER_FLAG]: v }), false, String(v))
  }
  assert.equal(laterTiersEnabled({ [LATER_TIER_FLAG]: 'true' }), true)
})

// Every route of every gated router, plus the exact baseline probes (free credit, login injection, inference).
const GATED = [
  ['POST', '/api/auth/register', { email: 'gate@example.com', password: 'abcd1234' }],
  ['POST', '/api/auth/login', { email: { contains: '@' }, password: 'abcd1234' }],
  ['POST', '/api/auth/logout'], ['GET', '/api/auth/me'],
  ['GET', '/api/user/jobs'], ['GET', '/api/user/wallet'], ['GET', '/api/user/invoices'], ['GET', '/api/user/referrals'], ['POST', '/api/user/jobs/x/cancel'],
  ['GET', '/api/wallet/transactions'], ['POST', '/api/wallet/topup', { amount: 5000 }],
  ['GET', '/api/notifications'], ['POST', '/api/notifications/x/read'], ['POST', '/api/notifications/read-all'], ['GET', '/api/notifications/preferences'],
  ['PUT', '/api/notifications/preferences', {}], ['POST', '/api/notifications/push/subscribe', {}], ['DELETE', '/api/notifications/push/unsubscribe'], ['GET', '/api/notifications/push/vapid-key'],
  ['POST', '/api/growth/ambassador/register', {}], ['GET', '/api/growth/ambassador/me'],
  ['POST', '/api/growth/ambassador/event', { ambassadorId: 'x', eventType: 'content', rewardNGN: 250000 }],
  ['GET', '/api/growth/leaderboard'], ['POST', '/api/growth/workshop', { creditReward: 100000 }], ['POST', '/api/growth/workshop/x/complete', { attendees: 1 }],
  ['GET', '/api/growth/k-factor'], ['GET', '/api/growth/trends'],
  ['GET', '/api/courses'], ['GET', '/api/courses/some-course'], ['POST', '/api/courses/x/enroll'], ['GET', '/api/courses/my/enrollments'], ['GET', '/api/courses/my/x'],
  ['POST', '/api/courses/lessons/x/complete'], ['GET', '/api/courses/certificates/x'],
  ['POST', '/api/inference/chat', { model: 'x', messages: [] }, { 'x-api-key': 'k' }], ['POST', '/api/inference/stream', {}, { 'x-api-key': 'k' }], ['GET', '/api/inference/models'],
  ['POST', '/api/sme/chat', { message: 'hi' }, { 'x-api-key': 'k' }], ['GET', '/api/sme/usage'], ['GET', '/api/sme/models'],
  ['GET', '/api/v1/health'], ['GET', '/api/v1/models'], ['POST', '/api/v1/chat/completions', {}, { authorization: 'Bearer k' }], ['GET', '/api/v1/usage']
]

test('flag off: every route of every later-tier router answers 404 in plain words', async () => {
  const base = await serve()
  for (const [method, path, body, headers] of GATED) {
    const r = await call(base, method, path, body, headers)
    assert.deepEqual([r.status, r.body], [404, { error: NOT_AVAILABLE_HTTP }], `${method} ${path}`)
  }
})

test('flag off: the baseline free-credit and login-injection probes create nothing', async () => {
  const base = await serve()
  const email = `gate_${process.pid}_${Date.now()}@example.com`
  assert.equal((await call(base, 'POST', '/api/auth/register', { email, password: 'abcd1234' })).status, 404)
  assert.equal(await prisma.user.count({ where: { email } }), 0, 'no web account is created')
  const before = await prisma.walletLedger.count({ where: { type: { in: ['ambassador_reward', 'course_reward'] } } })
  assert.equal((await call(base, 'POST', '/api/growth/ambassador/event', { ambassadorId: 'x', eventType: 'content', rewardNGN: 250000 })).status, 404)
  assert.equal((await call(base, 'POST', '/api/growth/workshop/x/complete', { attendees: 1 })).status, 404)
  assert.equal(await prisma.walletLedger.count({ where: { type: { in: ['ambassador_reward', 'course_reward'] } } }), before, 'no reward is credited')
})

test('flag off: admin and Paystack routes are not gated', async () => {
  const base = await serve()
  // Reaches the admin router: no key → 401, not the gate's 404.
  assert.equal((await call(base, 'GET', '/api/admin/stats')).status, 401)
  // Reaches the Paystack router: unsigned → 401, not 404.
  assert.equal((await call(base, 'POST', '/webhook/paystack', { event: 'charge.success' })).status, 401)
})

test('flag on ("true"): the routers are reachable again', async () => {
  const base = await serve()
  process.env[LATER_TIER_FLAG] = 'true'
  // Each request now reaches its router and gets that router's own answer, not the gate's 404.
  const me = await call(base, 'GET', '/api/auth/me')
  assert.equal(me.status, 401, 'requireAuth answers without a token')
  const ev = await call(base, 'POST', '/api/growth/ambassador/event', { ambassadorId: 'no-such-ambassador', eventType: 'content' }, {})
  assert.equal(ev.status, 401, 'growth routes need a web login')
  const login = await call(base, 'POST', '/api/auth/login', { email: { contains: '@' }, password: 'abcd1234' })
  assert.deepEqual([login.status, login.body.error], [400, 'Email and password must be text.'], 'login validation still applies')
})

// ---------- Telegram ----------
function fakeCtx(message, session = {}) {
  const replies = []
  return { ctx: { message, session, reply: async t => { replies.push(t) } }, replies }
}
async function runGate(message, session) {
  const { ctx, replies } = fakeCtx(message, session)
  let nextCalled = false
  await laterTierBotGate(ctx, async () => { nextCalled = true })
  return { replies, nextCalled, session: ctx.session }
}

test('commandName reads the command, with or without @bot and arguments', () => {
  assert.equal(commandName('/infer'), 'infer')
  assert.equal(commandName('/Infer@voltcore_bot hello'), 'infer')
  assert.equal(commandName('/redeem ABC123'), 'redeem')
  assert.equal(commandName('2'), null)
  assert.equal(commandName('please /infer'), null)
  assert.equal(commandName(undefined), null)
})

test('flag off: every later-tier command is refused and never reaches its handler', async () => {
  for (const name of LATER_TIER_COMMANDS) {
    for (const text of [`/${name}`, `/${name}@voltcore_bot`, `/${name} some args`]) {
      const r = await runGate({ text })
      assert.deepEqual([r.nextCalled, r.replies], [false, [NOT_AVAILABLE_BOT]], text)
    }
  }
  const doc = await runGate({ document: { file_name: 'data.jsonl' } })
  assert.deepEqual([doc.nextCalled, doc.replies], [false, [NOT_AVAILABLE_BOT]], 'dataset upload')
})

test('flag off: Tier 1 commands and plain messages pass through untouched', async () => {
  for (const text of ['/start', '/topup', '/topup 5000', '/balance', '/transactions', '/jobs', '/status ab12', '/canceljob ab12',
    '/activejobs', '/cancelall', '/cancel', '/invoices', '/language', '1', '2', '4', 'hello']) {
    const r = await runGate({ text })
    assert.deepEqual([r.nextCalled, r.replies], [true, []], text)
  }
  const voice = await runGate({ voice: { file_id: 'x' } })
  assert.equal(voice.nextCalled, true, 'voice notes still reach their handler')
})

test('flag off: a pending inference prompt or dataset upload from before the gate is cleared', async () => {
  const r = await runGate({ text: 'summarise this for me' }, { awaitingInferencePrompt: true, awaitingUploadSmeId: 'sme1' })
  assert.equal(r.nextCalled, true)
  assert.equal(r.session.awaitingInferencePrompt, false)
  assert.equal(r.session.awaitingUploadSmeId, null)
})

test('flag on: later-tier commands reach their handlers again', async () => {
  process.env[LATER_TIER_FLAG] = 'true'
  const r = await runGate({ text: '/infer' }, { awaitingInferencePrompt: true })
  assert.deepEqual([r.nextCalled, r.replies, r.session.awaitingInferencePrompt], [true, [], true])
})

// ---------- Queue ----------
test('queue: only inference work is later-tier; GPU provisioning, metering and unknown names are not the gate\'s', () => {
  assert.equal(isLaterTierQueueJob({ name: 'meter-usage', data: { jobId: 'j' } }), false)
  assert.equal(isLaterTierQueueJob({ name: 'provision-gpu', data: { jobType: 'gpu' } }), false)
  assert.equal(isLaterTierQueueJob({ name: 'provision-gpu', data: {} }), false)
  assert.equal(isLaterTierQueueJob({ name: 'provision-gpu', data: { jobType: 'inference' } }), true)
  // An unknown name (say a future Tier 1 job carrying a GPU jobId) must never be failed by the gate.
  assert.equal(isLaterTierQueueJob({ name: 'some-new-name', data: { jobId: 'j' } }), false)
  assert.equal(isLaterTierQueueJob({ name: 'some-new-name', data: { jobType: 'inference' } }), false)
  assert.equal(isLaterTierQueueJob(undefined), false)
})

// Every .js file under src, for the scans below.
function srcFiles(dir = fileURLToPath(new URL('../src', import.meta.url))) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? srcFiles(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : [])
}

test('queue: every job name added anywhere in src is classified in QUEUE_JOB_NAMES', () => {
  const found = new Set()
  const unreadable = []
  for (const file of srcFiles()) {
    const code = readFileSync(file, 'utf8')
    for (const m of code.matchAll(/\.add(Bulk)?\(\s*(['"])?([\w-]*)/g)) {
      // Only queue calls: the receiver name ends in queue/Queue (gpuQueue.add, queue.add).
      const before = code.slice(Math.max(0, m.index - 40), m.index)
      if (!/[qQ]ueue\s*$/.test(before)) continue
      if (m[1] || !m[2]) unreadable.push(`${path.basename(file)}: ${code.slice(m.index - 20, m.index + 30).replace(/\s+/g, ' ')}`)
      else found.add(m[3])
    }
  }
  assert.deepEqual(unreadable, [], 'queue.add must use a literal job name (and no addBulk), so it can be classified')
  assert.ok(found.size > 0, 'the scan found the queue.add calls')
  for (const name of found) assert.ok(QUEUE_JOB_NAMES.includes(name), `unclassified queue job name: ${name}; add it to QUEUE_JOB_NAMES and give the worker a branch`)
})

test('queue: src creates exactly one BullMQ Queue', () => {
  const hits = srcFiles().flatMap(f => (readFileSync(f, 'utf8').match(/new\s+Queue\s*\(/g) || []).map(() => path.basename(f)))
  assert.deepEqual(hits, ['index.js'])
})
