#!/usr/bin/env node
/**
 * ================================================================================
 *   ⚠️  NEVER POINT THIS AT PRODUCTION.  ⚠️
 *   It hammers the server with many concurrent requests. Run it against a local app
 *   (npm start / npm run dev on your machine, with a local database).
 * ================================================================================
 * VoltCore load test:  npm run load -- [concurrency] [duration-seconds]
 * Example:             npm run load -- 10 60
 *
 * Safety rules:
 *   - LOCAL ONLY. Refuses any TEST_BASE_URL that is not localhost / 127.0.0.1 / ::1
 *     (default http://localhost:3000). There is no override.
 *   - Default concurrency 10 (max 200), default duration 60s (max 600s).
 *   - Needs ADMIN_API_KEY; exits if missing. The key is sent only in the x-api-key
 *     header and is never printed.
 *   - Only money-free routes: health, readiness, metrics, admin GETs and read-only user
 *     routes for ONE throwaway user registered at the start through
 *     POST /api/auth/register (loadtest-<time>@example.test). That registration runs only
 *     if the DATABASE_URL this script sees (environment or .env) is on localhost;
 *     otherwise user routes are skipped. Nothing tops up, provisions, refunds or calls a
 *     GPU or inference provider.
 *   - 429 responses are reported as "rate limited", separately from failures. If more
 *     than half the requests were rate limited, the run FAILS: it measured the limiter,
 *     not the app.
 */
import 'dotenv/config'

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]']
const isLocalHost = h => LOCAL_HOSTS.includes(h)

const positional = process.argv.slice(2).filter(a => !a.startsWith('--'))

function fail(msg) {
  console.error(`\n❌ ${msg}\n`)
  process.exit(2)
}

let target
try {
  target = new URL(process.env.TEST_BASE_URL || 'http://localhost:3000')
} catch {
  fail('TEST_BASE_URL is not a valid URL.')
}
const BASE_URL = target.origin // origin only: never prints credentials embedded in a URL
if (!isLocalHost(target.hostname)) {
  fail(`Refusing to load-test ${BASE_URL}: it is not localhost.\n   This script only runs against a local app. It must never be pointed at production.`)
}

const ADMIN_KEY = process.env.ADMIN_API_KEY
if (!ADMIN_KEY) fail('ADMIN_API_KEY is not set. Set it for the target server (never printed).')

const CONCURRENCY = Number.parseInt(positional[0] ?? '10', 10)
const DURATION_SEC = Number.parseInt(positional[1] ?? '60', 10)
if (!(CONCURRENCY >= 1 && CONCURRENCY <= 200)) fail('Concurrency must be between 1 and 200.')
if (!(DURATION_SEC >= 1 && DURATION_SEC <= 600)) fail('Duration must be between 1 and 600 seconds.')

// ---------------- endpoints (all money-free) ----------------
const ENDPOINTS = [
  { method: 'GET', path: '/health', auth: 'none' },
  { method: 'GET', path: '/ready', auth: 'none' },
  { method: 'GET', path: '/metrics', auth: 'admin' },
  { method: 'GET', path: '/api/admin/stats', auth: 'admin' },
  { method: 'GET', path: '/api/admin/health', auth: 'admin' },
  { method: 'GET', path: '/api/admin/queue', auth: 'admin' }
]
const USER_ENDPOINTS = [
  { method: 'GET', path: '/api/auth/me', auth: 'user' },
  { method: 'GET', path: '/api/user/jobs', auth: 'user' },
  { method: 'GET', path: '/api/user/wallet', auth: 'user' },
  { method: 'GET', path: '/api/user/invoices', auth: 'user' },
  { method: 'GET', path: '/api/user/referrals', auth: 'user' },
  { method: 'GET', path: '/api/wallet/transactions', auth: 'user' }
]

let userToken = null

/**
 * Register one throwaway user (POST /api/auth/register) and keep its token for the
 * read-only user routes. The target is already known to be local. As a second guard, this
 * runs only if the DATABASE_URL this script sees (environment or .env, i.e. what a local
 * app started from this folder uses) is on localhost. Only "local"/"not local" is printed.
 */
function localDatabaseConfigured() {
  try { return isLocalHost(new URL(process.env.DATABASE_URL).hostname) } catch { return false }
}

async function setUpUser() {
  if (!localDatabaseConfigured()) {
    console.log('User routes:  skipped (DATABASE_URL is missing or not on localhost: no throwaway user created)')
    return
  }
  const email = `loadtest-${Date.now()}@example.test`
  const password = `lt-${Math.random().toString(36).slice(2)}-${Date.now()}`
  try {
    const res = await fetch(`${BASE_URL}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, firstName: 'LoadTest' }),
      signal: AbortSignal.timeout(10_000)
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok && data.token) {
      userToken = data.token
      ENDPOINTS.push(...USER_ENDPOINTS)
      console.log(`User routes:  on (throwaway user ${email})`)
    } else {
      console.log(`User routes:  skipped (could not register a throwaway user: HTTP ${res.status})`)
    }
  } catch (err) {
    console.log(`User routes:  skipped (register failed: ${err.message})`)
  }
}

// ---------------- requests ----------------
const results = {
  requests: 0,
  successes: 0,
  failures: 0,
  rateLimited: 0,
  latencies: [],
  failuresByEndpoint: {},
  rateLimitedByEndpoint: {}
}
const bump = (map, key) => { map[key] = (map[key] || 0) + 1 }

async function makeRequest(endpoint) {
  const start = Date.now()
  const headers = {}
  if (endpoint.auth === 'admin') headers['x-api-key'] = ADMIN_KEY
  if (endpoint.auth === 'user') headers.authorization = `Bearer ${userToken}`
  const label = `${endpoint.method} ${endpoint.path}`
  results.requests++

  try {
    const res = await fetch(`${BASE_URL}${endpoint.path}`, {
      method: endpoint.method,
      headers,
      signal: AbortSignal.timeout(10_000)
    })
    await res.arrayBuffer().catch(() => {}) // drain the body so the connection is reused
    results.latencies.push(Date.now() - start)

    if (res.ok) results.successes++
    else if (res.status === 429) { results.rateLimited++; bump(results.rateLimitedByEndpoint, label) }
    else { results.failures++; bump(results.failuresByEndpoint, `${label} → HTTP ${res.status}`) }
  } catch (err) {
    results.failures++
    bump(results.failuresByEndpoint, `${label} → ${err.name === 'TimeoutError' ? 'timed out after 10s' : err.message}`)
  }
}

async function worker() {
  const endTime = Date.now() + DURATION_SEC * 1000
  while (Date.now() < endTime) {
    await makeRequest(ENDPOINTS[Math.floor(Math.random() * ENDPOINTS.length)])
    await new Promise(r => setTimeout(r, 50 + Math.random() * 200))
  }
}

// ---------------- run + report ----------------
async function main() {
  console.log('\n🔥 VoltCore Load Test  (never point this at production)')
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━')
  console.log(`Target:       ${BASE_URL}`)
  console.log(`Concurrency:  ${CONCURRENCY} workers`)
  console.log(`Duration:     ${DURATION_SEC}s`)
  await setUpUser()
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━\n')

  const start = Date.now()
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()))
  const elapsed = (Date.now() - start) / 1000

  const sorted = [...results.latencies].sort((a, b) => a - b)
  const pct = p => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] || 0
  const avg = sorted.length ? sorted.reduce((s, l) => s + l, 0) / sorted.length : 0
  const share = n => results.requests ? `${((n / results.requests) * 100).toFixed(1)}%` : 'n/a'

  console.log('📊 RESULTS')
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━')
  console.log(`Total requests:  ${results.requests}`)
  console.log(`Successes:       ${results.successes} (${share(results.successes)})`)
  console.log(`Rate limited:    ${results.rateLimited} (${share(results.rateLimited)})  [HTTP 429, not counted as failures]`)
  console.log(`Failures:        ${results.failures} (${share(results.failures)})`)
  console.log(`Requests/sec:    ${(results.requests / elapsed).toFixed(1)}`)
  console.log('\n⏱️  Latency:')
  console.log(`  Avg:  ${avg.toFixed(0)}ms`)
  console.log(`  p50:  ${pct(0.5)}ms`)
  console.log(`  p95:  ${pct(0.95)}ms`)
  console.log(`  p99:  ${pct(0.99)}ms`)

  if (Object.keys(results.rateLimitedByEndpoint).length) {
    console.log('\n🚦 Rate limited by endpoint:')
    for (const [k, n] of Object.entries(results.rateLimitedByEndpoint)) console.log(`  ${n}× ${k}`)
    console.log('  (Admin routes lock after 10 wrong keys in 15 min: check ADMIN_API_KEY matches the server.)')
  }
  if (Object.keys(results.failuresByEndpoint).length) {
    console.log('\n⚠️  Failures by endpoint:')
    for (const [k, n] of Object.entries(results.failuresByEndpoint)) console.log(`  ${n}× ${k}`)
  }

  const failureRate = results.requests ? results.failures / results.requests : 1
  const rateLimitedShare = results.requests ? results.rateLimited / results.requests : 0
  if (rateLimitedShare > 0.5) {
    console.log(`\n❌ LOAD TEST FAILED: rate limited, not a real result (${share(results.rateLimited)} of requests got HTTP 429).`)
    console.log('   The numbers above measure the rate limiter, not the app. The app allows 60 requests a')
    console.log('   minute per address: start the LOCAL app with RATE_LIMIT_PER_MINUTE raised (e.g. 100000)')
    console.log('   for load testing. Also check ADMIN_API_KEY (wrong keys lock out after 10 tries).')
    process.exit(1)
  }
  const passed = results.requests > 0 && failureRate < 0.01 && pct(0.95) < 2000
  console.log(`\n${passed ? '✅ LOAD TEST PASSED' : '❌ LOAD TEST FAILED'}  (failures < 1% and p95 < 2000ms)`)
  process.exit(passed ? 0 : 1)
}

main().catch(err => {
  console.error(`Load test error: ${err?.message || err}`)
  process.exit(1)
})
