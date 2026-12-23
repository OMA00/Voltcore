// ============================================================
// Shared Redis connection factory
// ------------------------------------------------------------
// Every Redis connection in the app is built here, so the Railway-specific
// options live in one place:
//
//   family: 0  Railway's private network (*.railway.internal) resolves over
//              IPv6. ioredis defaults to IPv4 only (family 4), which fails with
//              ENOTFOUND. family: 0 lets DNS return either.
//
//   maxRetriesPerRequest: null  Required by BullMQ for its blocking
//              connections. Without it, workers throw when Redis blips.
//
// Before this file, BullMQ was given `{ url: REDIS_URL }`. Neither BullMQ nor
// ioredis reads a `url` option, so every queue and worker silently connected
// to localhost:6379 instead of REDIS_URL.
// ============================================================
import { Redis as IORedis } from 'ioredis'
import { createClient } from 'redis'
import { Redis as TelegrafRedisStore } from '@telegraf/session/redis'

function redisUrl() {
  const url = process.env.REDIS_URL
  if (!url) throw new Error('REDIS_URL is not set')
  return url
}

/** General-purpose ioredis client (caches, app sessions). */
export function createRedis(options = {}) {
  const client = new IORedis(redisUrl(), { family: 0, ...options })
  // Without a listener ioredis prints "[ioredis] Unhandled error event" on every retry,
  // burying the real cause in the logs. Log each distinct error once per connection.
  let last = ''
  client.on('error', err => {
    if (err.message !== last) { last = err.message; console.error(`Redis connection error: ${err.message}`) }
  })
  return client
}

/**
 * Connection for a BullMQ Queue or Worker. Give each Worker its own:
 * workers hold blocking commands open, so they cannot share one connection.
 */
export function createBullConnection() {
  return createRedis({ maxRetriesPerRequest: null })
}

let telegrafStore = null
let telegrafClient = null

/**
 * Telegraf session store, created once per process.
 * @telegraf/session uses the `redis` (node-redis) package, not ioredis, so the
 * IPv6 option is socket.family there. The store calls connect() when it is
 * built, so it must be a singleton: initTelegramBot() runs in several places.
 */
export function getTelegrafSessionStore() {
  if (!telegrafStore) {
    const client = createClient({ url: redisUrl(), socket: { family: 0 } })
    let last = ''
    client.on('error', err => {
      if (err.message !== last) { last = err.message; console.error('Telegraf session Redis error:', err.message) }
    })
    telegrafStore = TelegrafRedisStore({ client })
    telegrafClient = client
  }
  return telegrafStore
}

/** Close the session store's connection (tests that drive the real bot need this to exit). */
export async function closeTelegrafSessionStore() {
  const client = telegrafClient
  telegrafStore = null
  telegrafClient = null
  if (client?.isOpen) await client.quit()
}
