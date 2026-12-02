// ============================================================
// Admin authentication, shared by /api/admin and /api/keys.
//
//   - The key is accepted ONLY in the x-api-key header. A key in the URL (?api_key=)
//     ends up in proxy logs, browser history and Railway's HTTP logs, so it is refused.
//   - Timing-safe comparison: both sides are hashed to a fixed length, then compared with
//     crypto.timingSafeEqual, so response time does not reveal how much of a guess matched.
//   - Failed attempts are rate-limited: MAX_FAILURES per WINDOW_MS per client address.
//     While locked, even the right key is refused (otherwise a guesser could still tell
//     when it hit). Counters live in memory: one instance today; a restart clears them.
//   - If ADMIN_API_KEY is not set, every request is refused.
//   - The key, and anything a caller sent as a key, is never logged or echoed.
//
// Note: the app does not set Express "trust proxy", so behind Railway every request
// shares the proxy's address and the limit acts as ONE limit for all callers.
// ============================================================
import crypto from 'node:crypto'

export const MAX_FAILURES = 10
export const WINDOW_MS = 15 * 60_000

function digest(s) {
  return crypto.createHash('sha256').update(String(s), 'utf8').digest()
}

/** Constant-time string equality (any lengths; never throws). */
export function safeEqual(a, b) {
  return crypto.timingSafeEqual(digest(a), digest(b))
}

export function createAdminAuth({
  getKey = () => process.env.ADMIN_API_KEY,
  now = () => Date.now(),
  log = (m) => console.warn(m)
} = {}) {
  const failures = new Map() // client -> { count, since }

  function lockedFor(client) {
    const f = failures.get(client)
    if (!f) return 0
    const left = f.since + WINDOW_MS - now()
    if (left <= 0) { failures.delete(client); return 0 }
    return f.count >= MAX_FAILURES ? left : 0
  }

  function recordFailure(client, why) {
    const f = failures.get(client)
    if (!f || f.since + WINDOW_MS <= now()) failures.set(client, { count: 1, since: now() })
    else f.count++
    const count = failures.get(client).count
    log(`🔒 Admin auth refused (${why}) from ${client}: ${count}/${MAX_FAILURES} in this window`)
  }

  function middleware(req, res, next) {
    const client = req.ip || 'unknown'
    const left = lockedFor(client)
    if (left > 0) {
      res.set('Retry-After', String(Math.ceil(left / 1000)))
      return res.status(429).json({ error: 'Too many failed admin key attempts. Try again later.' })
    }

    if (req.query && 'api_key' in req.query) {
      recordFailure(client, 'key sent in URL')
      return res.status(401).json({ error: 'Send the admin key in the x-api-key header, not in the URL.' })
    }

    const expected = getKey()
    const given = req.headers['x-api-key']
    if (!expected) {
      log('🔒 Admin auth refused: ADMIN_API_KEY is not set')
      return res.status(401).json({ error: 'Unauthorized' })
    }
    if (typeof given !== 'string' || !given || !safeEqual(given, expected)) {
      recordFailure(client, given ? 'wrong key' : 'no key')
      return res.status(401).json({ error: 'Unauthorized' })
    }
    failures.delete(client)
    next()
  }

  return middleware
}

export const authenticateAdmin = createAdminAuth()

/**
 * Admin WRITE actions (credit, refund, cancel, set-limit, cancel-all, reconcile, DLQ
 * review/retry, clearing errors, issuing/revoking API keys) are OFF unless
 * ADMIN_WRITE_ROUTES_ENABLED is exactly "true". Read-only GETs are unaffected.
 * Mount AFTER authenticateAdmin, so a caller without the key gets 401 and learns nothing.
 * Turn it on in Railway only for the minutes you need it, then remove it.
 */
export const WRITES_FLAG = 'ADMIN_WRITE_ROUTES_ENABLED'
const READ_METHODS = ['GET', 'HEAD', 'OPTIONS']

export function adminWritesGate(req, res, next) {
  if (READ_METHODS.includes(req.method)) return next()
  if (process.env[WRITES_FLAG] === 'true') return next()
  console.warn(`🔒 Admin write refused (switched off): ${req.method} ${req.baseUrl}${req.path}`)
  res.status(403).json({ error: `Admin write actions are switched off on this server. Set ${WRITES_FLAG}=true to enable them for a deliberate action.` })
}

/**
 * Plain-reason 500 for admin routes: the detail goes to the log, the caller gets a
 * plain sentence. Raw errors can carry SQL, hostnames or internal ids.
 */
export function adminServerError(res, route, err) {
  console.error(`⚠️ Admin ${route} failed: ${err?.message || err}`)
  res.status(500).json({ error: 'Something went wrong on our side. The details are in the server log.' })
}
