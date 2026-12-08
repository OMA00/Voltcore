// ============================================================
// Readiness: can this instance reach Postgres and Redis right now?
//
// Used by GET /ready. Kept cheap on purpose, because the route is public:
//   - each check has a short timeout, so a hung dependency cannot hold requests open;
//   - the answer is cached for CACHE_MS and concurrent callers share one in-flight check,
//     so a flood of requests costs at most one SELECT 1 + one PING per CACHE_MS;
//   - one dedicated Redis client, created on first use (never one per request).
//
// Responses carry plain reasons only ("database unreachable"). The raw error, which can
// contain host or user names, goes to the log.
// ============================================================
import { prisma } from '../db/prisma.js'
import { createRedis } from '../db/redis.js'

export const CHECK_TIMEOUT_MS = 1500
export const CACHE_MS = 2000

let redis = null
function readinessRedis() {
  if (!redis) {
    // The offline queue stays on so the first PING waits for the initial connect (with it
    // off, the first check always failed). The caller's timeout bounds that wait, the cache
    // bounds how many PINGs can queue, and maxRetriesPerRequest: 1 drops queued PINGs after
    // one failed reconnect instead of keeping them.
    redis = createRedis({ connectTimeout: CHECK_TIMEOUT_MS, maxRetriesPerRequest: 1 })
  }
  return redis
}

const defaultDeps = {
  now: () => Date.now(),
  checkDatabase: () => prisma.$queryRaw`SELECT 1`,
  checkRedis: () => readinessRedis().ping(),
  log: (msg) => console.error(msg)
}

function withTimeout(promiseFn, ms) {
  let timer
  return Promise.race([
    Promise.resolve().then(promiseFn),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms) })
  ]).finally(() => clearTimeout(timer))
}

const CHECKS = [
  ['database', 'checkDatabase', 'database unreachable'],
  ['redis', 'checkRedis', 'redis unreachable']
]

async function runChecks(d) {
  const results = await Promise.all(CHECKS.map(async ([name, fn, reason]) => {
    const started = Date.now()
    try {
      await withTimeout(d[fn], CHECK_TIMEOUT_MS)
      return { name, healthy: true, latency: Date.now() - started }
    } catch (err) {
      d.log(`⚠️ /ready: ${name} check failed: ${err.message}`)
      return { name, healthy: false, latency: null, reason }
    }
  }))
  const reasons = results.filter(r => !r.healthy).map(r => r.reason)
  // Per-check result for the admin health panel: { database: { healthy, latency }, redis: {...} }
  const checks = Object.fromEntries(results.map(r => [r.name, { healthy: r.healthy, latency: r.latency }]))
  return { ready: reasons.length === 0, reasons, checks, checkedAt: d.now() }
}

/**
 * Call once at boot. Prisma's first query starts its engine and opens a connection
 * (about 2s locally, against ~2ms afterwards), and the readiness Redis client connects
 * on creation. Doing both now keeps that one-off cost out of the first /ready.
 */
export function warmReadiness() {
  prisma.$connect().catch(err => console.error(`⚠️ /ready warm-up: database connect failed: ${err.message}`))
  readinessRedis()
}

let cached = null
let inFlight = null

/** { ready, reasons[], checkedAt }. Cached for CACHE_MS; concurrent calls share one check. */
export async function getReadiness(deps = {}) {
  const d = { ...defaultDeps, ...deps }
  if (cached && d.now() - cached.checkedAt < CACHE_MS) return cached
  if (!inFlight) {
    inFlight = runChecks(d).then(r => { cached = r; return r }).finally(() => { inFlight = null })
  }
  return inFlight
}

/** Tests only. */
export function _resetReadiness() { cached = null; inFlight = null }

/** Close the readiness Redis client (tests, or a clean shutdown). Safe to call more than once. */
export async function closeReadiness() {
  if (!redis) return
  const r = redis
  redis = null
  try { await r.quit() } catch { r.disconnect() }
}
