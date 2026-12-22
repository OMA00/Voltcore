// ============================================================
// Per-IP rate limiting (Redis), wired in index.js after app.set('trust proxy', 1).
//
// req.ip is the real client address only because index.js trusts ONE proxy hop (Railway's
// edge). Without that, every visitor shares the proxy's address and one counter.
// The X-Forwarded-For header is never read directly: its left-hand entries are whatever
// the caller typed. With trust proxy = 1, Express takes the entry Railway's proxy added.
//
// Exempt: /health and /ready (platform health checks) and the Paystack webhook (signed,
// money path: a 429 there would delay crediting a customer's payment).
//
// Counting is atomic (MULTI: SET NX EX, INCR, PTTL), so a key can never be left without
// an expiry. If Redis is unavailable the request is allowed (fail open) and logged once.
// ============================================================
import { sessionRedis } from '../services/sessionStore.js'

export const RATE_PREFIX = 'ratelimit:'
export const WINDOW_SECONDS = 60
// Per minute per IP. RATE_LIMIT_PER_MINUTE overrides it (e.g. a LOCAL app under the load test).
export const MAX_REQUESTS = Number(process.env.RATE_LIMIT_PER_MINUTE) > 0 ? Number(process.env.RATE_LIMIT_PER_MINUTE) : 60
export const EXEMPT_PATHS = ['/health', '/ready', '/webhook/paystack']

/**
 * @param {{ store?: object, max?: number, windowSeconds?: number, log?: Function }} options
 *   store: an ioredis-compatible client (multi().set().incr().pttl().exec()).
 */
export function createRateLimit({ store = sessionRedis, max = MAX_REQUESTS, windowSeconds = WINDOW_SECONDS, log = m => console.error(m) } = {}) {
  let lastError = ''

  return async function rateLimitMiddleware(req, res, next) {
    if (EXEMPT_PATHS.includes(req.path)) return next()

    const key = `${RATE_PREFIX}${req.ip || 'unknown'}`
    let count, ttlMs
    try {
      const results = await store.multi()
        .set(key, 0, 'EX', windowSeconds, 'NX')
        .incr(key)
        .pttl(key)
        .exec()
      count = Number(results[1][1])
      ttlMs = Number(results[2][1])
    } catch (err) {
      if (err.message !== lastError) { lastError = err.message; log(`⚠️ Rate limit unavailable (allowing requests): ${err.message}`) }
      return next()
    }

    res.setHeader('X-RateLimit-Limit', max)
    res.setHeader('X-RateLimit-Remaining', Math.max(0, max - count))
    if (count > max) {
      const retryAfter = Math.max(1, Math.ceil(ttlMs / 1000))
      res.setHeader('Retry-After', retryAfter)
      return res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.', retryAfter })
    }
    next()
  }
}

export const rateLimitMiddleware = createRateLimit()

/**
 * Rate limit by user ID (for authenticated routes). Not wired anywhere yet.
 */
export function rateLimitByUser(req, res, next) {
  if (!req.user) return next()

  const key = `${RATE_PREFIX}user:${req.user.id}`
  const MAX_PER_USER = 120 // per minute

  sessionRedis.incr(key)
    .then((count) => {
      if (count === 1) {
        sessionRedis.expire(key, WINDOW_SECONDS)
      }

      if (count > MAX_PER_USER) {
        return res.status(429).json({
          error: 'User rate limit exceeded',
          retryAfter: WINDOW_SECONDS
        })
      }

      next()
    })
    .catch((err) => {
      console.error('User rate limit error:', err.message)
      next()
    })
}
