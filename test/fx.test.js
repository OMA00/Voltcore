// USD→NGN rate: fresh, stale-but-usable, and none (refused before any hold). Fakes only.
import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { getFxRateForJob, requireFxRate, refreshFxRate, bufferedRate, FxUnavailableError, FRESH_FOR_MS, _resetAlertTimer } from '../src/services/fx.js'
import { openGpuJob, holdReference } from '../src/services/billing.js'
import { handleProvisionJob } from '../src/services/gpujobs.js'
import { makeUser, balanceOf, ledgerOf, prisma } from './helpers.js'

after(() => prisma.$disconnect())
beforeEach(() => _resetAlertTimer())

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 10, 28, 12, 0, 0)
const PRIMARY = { result: 'success', rates: { NGN: 1365.96 } }
const FALLBACK = { usd: { ngn: 1356.21 } }

/** Fake cache, feeds and alerts. `feeds`: 'ok' | 'primary-down' | 'down' | 'nonsense' */
function fxDeps({ cached = null, feeds = 'ok' } = {}) {
  const log = { fetches: [], writes: [], alerts: [] }
  let store = cached
  return {
    log,
    deps: {
      now: () => NOW,
      readCache: async () => store,
      writeCache: async v => { store = v; log.writes.push(v) },
      alertAdmins: async t => { log.alerts.push(t) },
      fetchJson: async url => {
        log.fetches.push(url)
        const isPrimary = url.includes('er-api') || log.fetches.length === 1
        if (feeds === 'down') throw new Error('connect ECONNREFUSED')
        if (feeds === 'primary-down' && isPrimary) throw new Error('HTTP 503')
        if (feeds === 'nonsense' && isPrimary) return { result: 'success', rates: { NGN: 3.2 } }
        return isPrimary ? PRIMARY : FALLBACK
      }
    }
  }
}

// ---------------- rate selection ----------------

test('fresh cached rate is used as is, without calling a feed', async () => {
  const f = fxDeps({ cached: { rate: 1360, source: 'open.er-api.com', fetchedAt: NOW - 10 * 60_000 } })
  const fx = await getFxRateForJob(f.deps)
  assert.equal(fx.rate, 1360)
  assert.equal(fx.stale, false)
  assert.equal(f.log.fetches.length, 0)
})

test('cache older than an hour: refreshed from the primary feed and cached', async () => {
  const f = fxDeps({ cached: { rate: 1300, source: 'x', fetchedAt: NOW - FRESH_FOR_MS - 60_000 } })
  const fx = await getFxRateForJob(f.deps)
  assert.equal(fx.rate, 1365.96)
  assert.equal(fx.source, 'open.er-api.com')
  assert.equal(fx.stale, false)
  assert.equal(f.log.writes.length, 1)
})

test('primary feed down: the fallback feed is used', async () => {
  const f = fxDeps({ feeds: 'primary-down' })
  const v = await refreshFxRate(f.deps)
  assert.equal(v.rate, 1356.21)
  assert.equal(v.source, 'fawazahmed0/currency-api')
})

test('an implausible rate from a feed is rejected (fallback used instead)', async () => {
  const f = fxDeps({ feeds: 'nonsense' })
  const v = await refreshFxRate(f.deps)
  assert.equal(v.rate, 1356.21)
})

test('stale but usable: feeds down, 5h-old rate is used, flagged stale, admins alerted once', async () => {
  const f = fxDeps({ cached: { rate: 1350, source: 'open.er-api.com', fetchedAt: NOW - 5 * HOUR }, feeds: 'down' })
  const a = await getFxRateForJob(f.deps)
  const b = await getFxRateForJob(f.deps)
  assert.equal(a.rate, 1350)
  assert.equal(a.stale, true)
  assert.equal(b.stale, true)
  assert.equal(f.log.alerts.length, 1, 'one alert per hour, not one per job')
  assert.match(f.log.alerts[0], /last good USD→NGN rate/)
})

test('no usable rate: feeds down and the cached rate is over 24h old', async () => {
  const f = fxDeps({ cached: { rate: 1350, source: 'x', fetchedAt: NOW - 25 * HOUR }, feeds: 'down' })
  assert.equal(await getFxRateForJob(f.deps), null)
  await assert.rejects(requireFxRate(f.deps), FxUnavailableError)
  assert.equal(f.log.alerts.length, 1)
})

test('the 20% buffer is a calculation only', () => {
  assert.equal(bufferedRate(1000), 1200)
})

// ---------------- job creation: refused BEFORE any hold ----------------

test('no usable rate: the job is refused before the hold, wallet and ledger untouched', async () => {
  const u = await makeUser(5000)
  const f = fxDeps({ feeds: 'down' }) // nothing cached either
  await assert.rejects(
    openGpuJob({ userId: u.id, gpuType: '3090', hours: 2, pricePerHourNGN: 180 }, { requireFxRate: () => requireFxRate(f.deps) }),
    FxUnavailableError
  )
  assert.equal(await balanceOf(u.id), 5000)
  assert.equal((await ledgerOf(u.id)).length, 0)
  assert.equal(await prisma.job.count({ where: { userId: u.id } }), 0)
})

test('with a usable rate (even stale), the job is created and the hold taken', async () => {
  const u = await makeUser(5000)
  const f = fxDeps({ cached: { rate: 1350, source: 'x', fetchedAt: NOW - 5 * HOUR }, feeds: 'down' })
  const { job, fx } = await openGpuJob({ userId: u.id, gpuType: '3090', hours: 2, pricePerHourNGN: 180 }, { requireFxRate: () => requireFxRate(f.deps) })
  assert.equal(fx.stale, true)
  assert.equal(await balanceOf(u.id), 5000 - 360)
  assert.ok((await ledgerOf(u.id)).some(r => r.reference === holdReference(job.id)))
})

// ---------------- provisioning: never without a recorded rate ----------------

function workerFakes(fx) {
  const log = { provision: 0, user: 0 }
  return {
    log,
    queue: { add: async () => {} },
    deps: {
      getFxRateForJob: async () => fx,
      getCheapestProvider: async () => ({ name: 'runpod', price: 0.22 }),
      provision: { runpod: async () => { log.provision++; return { id: 'pod-fx', costPerHourUSD: 0.22, sshDetails: null } } },
      findPodsByName: async () => [],
      terminatePod: async () => true,
      sendToUser: async () => { log.user++ },
      sendToAdmins: async () => {},
      sleep: async () => {},
      lookupDelayMs: 0
    }
  }
}

test('rate gone by provisioning time: no pod is created and the full hold is refunded', async () => {
  const u = await makeUser(1000)
  const { job } = await openGpuJob({ userId: u.id, gpuType: '3090', hours: 2, pricePerHourNGN: 100 }, { requireFxRate: async () => ({ rate: 1400 }) })
  const w = workerFakes(null)
  const r = await handleProvisionJob({ jobId: job.id }, w.queue, w.deps)
  assert.equal(r.skipped, 'no-fx-rate')
  assert.equal(w.log.provision, 0, 'never provision without a rate')
  assert.equal(await balanceOf(u.id), 1000)
  assert.equal((await prisma.job.findUnique({ where: { id: job.id } })).status, 'failed')
  assert.equal(w.log.user, 1, 'user told in plain words')
})

test('the rate used at provisioning is recorded on the job (fxRateAtProvision)', async () => {
  const u = await makeUser(1000)
  const { job } = await openGpuJob({ userId: u.id, gpuType: '3090', hours: 2, pricePerHourNGN: 100 }, { requireFxRate: async () => ({ rate: 1400 }) })
  const w = workerFakes({ rate: 1365.96, source: 'open.er-api.com', fetchedAt: NOW, stale: false })
  const r = await handleProvisionJob({ jobId: job.id }, w.queue, w.deps)
  assert.equal(r.provisioned, true)
  const saved = await prisma.job.findUnique({ where: { id: job.id } })
  assert.equal(saved.fxRateAtProvision, 1365.96)
  assert.equal(saved.providerJobId, 'pod-fx')
})
