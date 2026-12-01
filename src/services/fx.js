// ============================================================
// USD → NGN exchange rate (fx.js)
//
// Founder decisions (Day 24):
//  - Free, keyless feeds, refreshed hourly and cached in Redis.
//      primary:  open.er-api.com (ExchangeRate-API open access; attribution:
//                "Rates By Exchange Rate API", https://www.exchangerate-api.com)
//      fallback: @fawazahmed0/currency-api via jsDelivr
//    Both publish the official/interbank mid rate and update about once a day.
//  - The 20% buffer is for the margin check and reports ONLY. Nothing here changes a
//    customer price.
//  - Last good rate is used while under 24 hours old (admins are alerted it is stale).
//  - No usable rate: new jobs are refused BEFORE the hold, and nothing is provisioned
//    without a recorded rate.
// ============================================================
import { createRedis } from '../db/redis.js'

export const FRESH_FOR_MS = 65 * 60 * 1000           // hourly refresh + a little slack
export const USABLE_FOR_MS = 24 * 60 * 60 * 1000     // stale but usable up to 24h
export const BUFFER = 0.20                           // margin checks and reports only
const REFRESH_EVERY_MS = 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 10_000
const ALERT_EVERY_MS = 60 * 60 * 1000
const CACHE_KEY = 'voltcore:fx:usd_ngn'
// Sanity bounds: reject a feed answer that cannot be a real USD→NGN rate.
const MIN_RATE = 100
const MAX_RATE = 100_000

export const SOURCES = [
  {
    name: 'open.er-api.com',
    url: () => process.env.FX_PRIMARY_URL || 'https://open.er-api.com/v6/latest/USD',
    parse: j => (j?.result === 'success' ? Number(j?.rates?.NGN) : NaN)
  },
  {
    name: 'fawazahmed0/currency-api',
    url: () => process.env.FX_FALLBACK_URL || 'https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json',
    parse: j => Number(j?.usd?.ngn)
  }
]

export class FxUnavailableError extends Error {
  constructor() {
    super('No usable USD→NGN exchange rate')
    this.name = 'FxUnavailableError'
  }
}

// ---------- default dependencies (tests replace these) ----------
let redis = null
const redisClient = () => (redis ||= createRedis())

const defaultDeps = {
  now: () => Date.now(),
  fetchJson: async url => {
    const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  },
  readCache: async () => {
    const raw = await redisClient().get(CACHE_KEY)
    return raw ? JSON.parse(raw) : null
  },
  writeCache: async value => { await redisClient().set(CACHE_KEY, JSON.stringify(value)) },
  alertAdmins: async text => {
    const { sendToAdmins } = await import('./messenger.js')
    await sendToAdmins(text)
  }
}
const withDeps = deps => ({ ...defaultDeps, ...deps })

let lastAlertAt = 0
async function alertOnce(d, text) {
  if (d.now() - lastAlertAt < ALERT_EVERY_MS) return
  lastAlertAt = d.now()
  console.warn(`⚠️ ${text}`)
  try { await d.alertAdmins(`⚠️ ${text}`) } catch {}
}
/** Test helper: forget when the last stale-rate alert was sent. */
export function _resetAlertTimer() { lastAlertAt = 0 }

/**
 * Fetch a fresh rate (primary, then fallback), validate it and cache it.
 * @returns {{ rate, source, fetchedAt }} or null if every source failed
 */
export async function refreshFxRate(deps = {}) {
  const d = withDeps(deps)
  for (const source of SOURCES) {
    try {
      const rate = source.parse(await d.fetchJson(source.url()))
      if (!(rate >= MIN_RATE && rate <= MAX_RATE)) throw new Error(`implausible rate ${rate}`)
      const value = { rate, source: source.name, fetchedAt: d.now() }
      await d.writeCache(value)
      return value
    } catch (err) {
      console.warn(`⚠️ FX source ${source.name} failed: ${err.message}`)
    }
  }
  return null
}

/**
 * The rate to use right now, or null if there is no usable rate.
 *  - cached and under ~1h old: used as is
 *  - older: try one refresh; if that fails, the cached rate is used while under 24h
 *    old (stale: true) and admins are alerted (at most once an hour)
 * @returns {{ rate, source, fetchedAt, stale: boolean }} | null
 */
export async function getFxRateForJob(deps = {}) {
  const d = withDeps(deps)
  let cached = null
  try { cached = await d.readCache() } catch (err) { console.warn(`⚠️ FX cache read failed: ${err.message}`) }

  if (cached && d.now() - cached.fetchedAt <= FRESH_FOR_MS) return { ...cached, stale: false }

  const fresh = await refreshFxRate(d)
  if (fresh) return { ...fresh, stale: false }

  if (cached && d.now() - cached.fetchedAt < USABLE_FOR_MS) {
    const hours = ((d.now() - cached.fetchedAt) / 3_600_000).toFixed(1)
    await alertOnce(d, `FX feeds are failing; using the last good USD→NGN rate (₦${cached.rate}, ${hours}h old).`)
    return { ...cached, stale: true }
  }

  await alertOnce(d, 'No usable USD→NGN rate (feeds failing, none cached in the last 24h). New GPU jobs are being refused.')
  return null
}

/** Like getFxRateForJob, but throws FxUnavailableError instead of returning null. */
export async function requireFxRate(deps = {}) {
  const fx = await getFxRateForJob(deps)
  if (!fx) throw new FxUnavailableError()
  return fx
}

/** Rate with the 20% buffer, for margin checks and reports ONLY (never customer prices). */
export function bufferedRate(rate) {
  return rate * (1 + BUFFER)
}

// Names the admin /fx route already uses.
export async function getFxRate(deps) { return (await getFxRateForJob(deps))?.rate ?? null }
export async function getBufferedFxRate(deps) {
  const rate = await getFxRate(deps)
  return rate == null ? null : bufferedRate(rate)
}

/**
 * Refresh hourly. The first refresh runs shortly after boot (it only writes the Redis
 * cache, never the database), so a rate is ready before the first job.
 */
export function startFxRefreshJob() {
  console.log('💱 FX refresh job started (hourly)')
  const run = () => refreshFxRate().then(v => {
    if (v) console.log(`💱 USD→NGN ₦${v.rate} (${v.source})`)
  }).catch(err => console.warn(`⚠️ FX refresh error: ${err.message}`))
  setTimeout(run, 5_000).unref?.()
  setInterval(run, REFRESH_EVERY_MS).unref?.()
}
