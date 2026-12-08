// /ready checks: plain reasons only, short timeouts, cached and shared. Fakes only.
import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { getReadiness, _resetReadiness, CHECK_TIMEOUT_MS, CACHE_MS } from '../src/services/readiness.js'

beforeEach(() => _resetReadiness())

function fakes({ db = 'ok', redis = 'ok', t = 1_000_000 } = {}) {
  const log = { db: 0, redis: 0, lines: [] }
  const behave = (kind) => {
    if (kind === 'ok') return Promise.resolve('PONG')
    if (kind === 'fail') return Promise.reject(new Error('connect ECONNREFUSED 10.1.2.3:5432 user=voltcore_prod'))
    return new Promise(() => {}) // 'hang'
  }
  const clock = { t }
  return {
    log, clock,
    deps: {
      now: () => clock.t,
      checkDatabase: () => { log.db++; return behave(db) },
      checkRedis: () => { log.redis++; return behave(redis) },
      log: (m) => log.lines.push(m)
    }
  }
}

test('both reachable: ready', async () => {
  const f = fakes()
  const r = await getReadiness(f.deps)
  assert.equal(r.ready, true)
  assert.deepEqual(r.reasons, [])
  assert.equal(r.checkedAt, f.clock.t)
  for (const name of ['database', 'redis']) {
    assert.equal(r.checks[name].healthy, true)
    assert.ok(Number.isFinite(r.checks[name].latency), `${name} latency is a number`)
  }
})

test('database down: plain reason only; raw error goes to the log, not the response', async () => {
  const f = fakes({ db: 'fail' })
  const r = await getReadiness(f.deps)
  assert.equal(r.ready, false)
  assert.deepEqual(r.reasons, ['database unreachable'])
  assert.deepEqual(r.checks.database, { healthy: false, latency: null })
  assert.equal(r.checks.redis.healthy, true)
  assert.doesNotMatch(JSON.stringify(r), /10\.1\.2\.3|voltcore_prod|ECONNREFUSED/)
  assert.match(f.log.lines[0], /database check failed/)
})

test('redis hangs: the check gives up after the timeout instead of holding the request', async () => {
  const f = fakes({ redis: 'hang' })
  const started = Date.now()
  const r = await getReadiness(f.deps)
  const took = Date.now() - started
  assert.deepEqual(r.reasons, ['redis unreachable'])
  assert.ok(took < CHECK_TIMEOUT_MS + 1000, `took ${took}ms`)
})

test('both down: both reasons', async () => {
  const f = fakes({ db: 'fail', redis: 'fail' })
  assert.deepEqual((await getReadiness(f.deps)).reasons, ['database unreachable', 'redis unreachable'])
})

test('cheap: a burst of requests runs one check, and the answer is reused until it expires', async () => {
  const f = fakes()
  await Promise.all(Array.from({ length: 50 }, () => getReadiness(f.deps)))
  assert.equal(f.log.db, 1)
  assert.equal(f.log.redis, 1)
  f.clock.t += CACHE_MS - 1
  await getReadiness(f.deps)
  assert.equal(f.log.db, 1, 'still cached')
  f.clock.t += 2
  await getReadiness(f.deps)
  assert.equal(f.log.db, 2, 'refreshed after expiry')
})
