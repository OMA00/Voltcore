// Actual provider cost at completion. Fake provider answers only; no network.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { recordActualCost, marginFor, MIN_MARGIN } from '../src/services/actualcost.js'
import { completeJob } from '../src/services/billing.js'
import { getActualPodCostUSD } from '../src/providers/pods.js'
import { makeUser, balanceOf, ledgerOf, prisma } from './helpers.js'

after(() => prisma.$disconnect())

/** A job in the state recordPod + completion leave it in. Estimate: $0.44/h × 2h. */
async function completedJob(over = {}) {
  const u = await makeUser(500)
  const job = await prisma.job.create({
    data: {
      userId: u.id, gpuType: '3090', requestedHours: 2, costPerHourNGN: 1500, totalCostNGN: 3000,
      status: 'completed', providerName: 'runpod', providerJobId: `pod-${Date.now()}-${Math.random()}`,
      startedAt: new Date(Date.now() - 2 * 3600_000), completedAt: new Date(),
      providerCostUSD: 0.88, fxRateAtProvision: 1400, billedNGN: 3000,
      ...over
    }
  })
  return { u, job }
}

function fakes(answer) {
  const log = { calls: 0, alerts: [], lines: [] }
  return {
    log,
    deps: {
      getActualCostUSD: async () => { log.calls++; if (answer instanceof Error) throw answer; return answer },
      alertAdmins: async t => { log.alerts.push(t) },
      log: m => log.lines.push(m)
    }
  }
}

const reload = id => prisma.job.findUnique({ where: { id } })

// ---------------- the calculation ----------------

test('margin: plain at the provisioning rate; the minimum check uses the 20%-buffered rate', () => {
  const m = marginFor({ billedNGN: 3000, fxRate: 1400, costUSD: 0.8 })
  assert.equal(m.costNGN, 1120)
  assert.equal(m.marginNGN, 1880)
  // buffered: 0.8 × 1680 = 1344 → (3000 - 1344) / 3000 = 55.2%
  assert.ok(Math.abs(m.bufferedMarginPct - 0.552) < 1e-9)
  assert.equal(m.belowMinimum, false)
})

test(`margin under ${MIN_MARGIN * 100}% at the buffered rate is flagged`, () => {
  // buffered: 1.5 × 1680 = 2520 → 16% < 25%   (plain margin would be 30%)
  const m = marginFor({ billedNGN: 3000, fxRate: 1400, costUSD: 1.5 })
  assert.equal(m.marginNGN, 900)
  assert.equal(m.belowMinimum, true)
})

// ---------------- recording ----------------

test('actual cost replaces the estimate and fills marginNGN; no money moves', async () => {
  const { u, job } = await completedJob()
  const f = fakes({ costUSD: 0.8, source: 'fake-billing' })
  const r = await recordActualCost(job.id, f.deps)
  assert.equal(r.recorded, true)
  const saved = await reload(job.id)
  assert.equal(saved.providerCostUSD, 0.8)
  assert.equal(saved.marginNGN, 1880)
  assert.equal(saved.billedNGN, 3000)
  assert.equal(await balanceOf(u.id), 500)
  assert.equal((await ledgerOf(u.id)).length, 0)
  assert.equal(f.log.alerts.length, 0)
})

test('recorded once: a second call does not ask the provider or overwrite', async () => {
  const { job } = await completedJob()
  await recordActualCost(job.id, fakes({ costUSD: 0.8 }).deps)
  const f2 = fakes({ costUSD: 0.5 })
  const r = await recordActualCost(job.id, f2.deps)
  assert.deepEqual(r, { recorded: false, reason: 'already recorded' })
  assert.equal(f2.log.calls, 0)
  assert.equal((await reload(job.id)).providerCostUSD, 0.8)
})

test('two racing calls: exactly one records', async () => {
  const { job } = await completedJob()
  const [a, b] = await Promise.all([
    recordActualCost(job.id, fakes({ costUSD: 0.8 }).deps),
    recordActualCost(job.id, fakes({ costUSD: 0.7 }).deps)
  ])
  assert.equal([a, b].filter(r => r.recorded).length, 1)
})

test('provider does not report a cost: the estimate stays and marginNGN stays empty', async () => {
  const { job } = await completedJob()
  const r = await recordActualCost(job.id, fakes(null).deps)
  assert.equal(r.reason, 'not reported by provider')
  const saved = await reload(job.id)
  assert.equal(saved.providerCostUSD, 0.88)
  assert.equal(saved.marginNGN, null)
})

test('implausible answers are not stored (negative, NaN, text, 10× the estimate)', async () => {
  for (const bad of [-1, NaN, 'about 3 dollars', 0.88 * 10 + 0.01]) {
    const { job } = await completedJob()
    const f = fakes({ costUSD: bad })
    const r = await recordActualCost(job.id, f.deps)
    assert.equal(r.reason, 'implausible provider answer', String(bad))
    assert.equal((await reload(job.id)).marginNGN, null)
    assert.match(f.log.lines[0], /implausible/)
  }
})

test('provider lookup throws: nothing stored, plain reason, raw error only in the log', async () => {
  const { job } = await completedJob()
  const f = fakes(new Error('401 Unauthorized {"token":"rk_live_xyz"}'))
  const r = await recordActualCost(job.id, f.deps)
  assert.deepEqual(r, { recorded: false, reason: 'provider lookup failed' })
  assert.equal((await reload(job.id)).marginNGN, null)
})

test('low margin: admins alerted once, in plain words, and no price is changed', async () => {
  const { job } = await completedJob()
  const f = fakes({ costUSD: 1.5 })
  const r = await recordActualCost(job.id, f.deps)
  assert.equal(r.belowMinimum, true)
  assert.equal(f.log.alerts.length, 1)
  assert.match(f.log.alerts[0], /Margin below 25%/)
  assert.match(f.log.alerts[0], /No price was changed/)
  await recordActualCost(job.id, f.deps)
  assert.equal(f.log.alerts.length, 1, 'not alerted twice')
  assert.equal((await reload(job.id)).costPerHourNGN, 1500)
})

test('skipped without asking the provider: not completed, no pod, no fx rate (legacy)', async () => {
  for (const [over, reason] of [
    [{ status: 'running' }, 'job is running'],
    [{ providerJobId: null }, 'no pod'],
    [{ fxRateAtProvision: null }, 'no fx rate recorded (legacy job)']
  ]) {
    const { job } = await completedJob(over)
    const f = fakes({ costUSD: 0.8 })
    assert.equal((await recordActualCost(job.id, f.deps)).reason, reason)
    assert.equal(f.log.calls, 0)
  }
})

// ---------------- the hook and the real function ----------------

test('completeJob records the actual cost once the job is completed', async () => {
  const { job } = await completedJob({ status: 'running', completedAt: null })
  const calls = []
  const r = await completeJob(job.id, new Date(), { recordCost: async id => { calls.push(id) } })
  assert.equal(r.completed, true)
  assert.deepEqual(calls, [job.id])
})

test('a failure while recording the cost never undoes the completion', async () => {
  const { job } = await completedJob({ status: 'running', completedAt: null })
  const r = await completeJob(job.id, new Date(), { recordCost: async () => { throw new Error('boom') } })
  assert.equal(r.completed, true)
  assert.equal((await reload(job.id)).status, 'completed')
})

test('the real provider function is NOT wired yet: it reports "not known" for every provider', async () => {
  assert.equal(await getActualPodCostUSD('runpod', 'pod-x', {}), null)
  assert.equal(await getActualPodCostUSD('vastai', '123', {}), null)
  // End to end with the real function: completion keeps the estimate, labelled by marginNGN = null.
  const { job } = await completedJob({ status: 'running', completedAt: null })
  assert.equal((await completeJob(job.id)).completed, true)
  const saved = await reload(job.id)
  assert.equal(saved.providerCostUSD, 0.88)
  assert.equal(saved.marginNGN, null)
})
