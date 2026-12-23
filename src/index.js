import 'dotenv/config'
import express from 'express'
import crypto from 'crypto'
import path from 'path'
import { fileURLToPath } from 'url'
import { initTelegramBot } from './bot/telegram.js'
import { initWhatsAppBot } from './bot/whatsapp.js'
import { prisma } from './db/prisma.js'
import { createBullConnection } from './db/redis.js'
import { Queue, Worker } from 'bullmq'
import { startJobPoller } from './services/jobPoller.js'
import { handleProvisionJob, handleMeterJob } from './services/gpujobs.js'
import { sendToUser } from './services/messenger.js'
import { acquireBotLock } from './services/botlock.js'
import inferenceRouter from './routes/inference.js'
import adminRouter from './routes/admin.js'
import { startFxRefreshJob } from './services/fx.js'
import { getReadiness, warmReadiness } from './services/readiness.js'
// TODO(gap): reconciliation.js was imported here but has never existed in any commit.
// Disabled until it is written (Day 23 audit, gap list). (healthCheck.js, also never written,
// is no longer needed: /api/admin/health uses the /ready checks.)
// import { startNightlyReconciliation } from './services/reconciliation.js'
import { startCreditExpiryJob } from './services/creditExpiry.js'
import { startTopupReminders } from './services/topupReminder.js'
import keysRouter from './routes/keys.js'
import { seedModels } from './services/modelRegistry.js'
import smeInferenceRouter from './routes/smeInference.js'
import { cleanupSessions } from './services/sessionStore.js'
import apiV1Router from './routes/apiV1.js'
import docsRouter from './routes/doc.js'
import { metricsMiddleware } from './middleware/metrics.js'
import { logger } from './services/logger.js'
import metricsRouter from './routes/metricsroute.js'
import { rateLimitMiddleware } from './middleware/ratelimit.js'
import { securityHeaders } from './middleware/securityheader.js'
import { LATER_TIER_API_PATHS, laterTierGate, laterTiersEnabled, isLaterTierQueueJob, NOT_AVAILABLE_BOT } from './config/scope.js'
import {
  jobsTotal,
  jobDuration,
  activeJobs,
  inferenceRequests,
  inferenceTokens,
  revenueTotal
} from './services/metrics.js'
// TODO(gap): alerting.js has been an empty file since Day 18 (a7c47d2), so it exports nothing.
// import { alertDeadLetterJob } from './services/alerting.js'
import cookieParser from 'cookie-parser'
import authRouter from './routes/auth.js'
import userRouter from './routes/user.js'
import coursesRouter from './routes/courses.js'
import { seedCourses } from './services/courseSeed.js' 
import growthRouter from './routes/growth.js'
import { startGrowthTracking } from './services/growth.js'
import { notifyJobComplete } from './services/notifications.js'
import paystackRouter, { captureRawBody } from './routes/paystack.js'
import walletRouter from './routes/wallet.js'
import notificationsRouter from './routes/notification.js'



// ============================================================
// ESM PATH SETUP
// ============================================================
const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

// ============================================================
// ENVIRONMENT VALIDATION
// ============================================================
const REQUIRED_ENV = ['TELEGRAM_BOT_TOKEN', 'DATABASE_URL', 'REDIS_URL']
REQUIRED_ENV.forEach(key => {
  if (!process.env[key]) {
    console.error(`Missing required environment variable: ${key}`)
    process.exit(1)
  }
})

// ============================================================
// EXPRESS APP
// ============================================================
const app = express()
// Railway puts exactly one proxy (its edge) in front of the app. Trusting one hop makes
// req.ip the real client address (the X-Forwarded-For entry that proxy added). Without it,
// req.ip is the proxy's address for EVERY visitor: the per-IP rate limit and the admin-key
// lockout would be one shared counter, and a stranger could lock the founder out of /admin.
app.set('trust proxy', 1)
// Do not announce the framework ("X-Powered-By: Express") to every visitor.
app.disable('x-powered-by')
// Security headers on every response, static pages included (middleware/securityheader.js).
app.use(securityHeaders)
// Keep the raw request bytes: the Paystack signature is an HMAC of exactly those bytes.
app.use(express.json({ verify: captureRawBody }))
app.use(metricsMiddleware)
app.use(express.static(path.join(__dirname, 'public')))
// Per-IP limit for everything below (static files above are not counted).
// /health, /ready and the Paystack webhook are exempt (middleware/ratelimit.js).
app.use(rateLimitMiddleware)

// ============================================================
// HEALTH CHECK
// ============================================================
app.get('/health', (req, res) => res.sendStatus(200))

// /health = the process is up. /ready = it can also reach Postgres and Redis.
// Checks are time-limited and cached briefly (services/readiness.js). On failure the detail
// goes to the log only; the response carries plain reasons, never raw errors.
app.get('/ready', async (req, res) => {
  const r = await getReadiness()
  const timestamp = new Date().toISOString()
  if (r.ready) return res.json({ status: 'ready', timestamp, uptime: process.uptime() })
  res.status(503).json({ status: 'not ready', reasons: r.reasons, timestamp })
})
warmReadiness() // open the DB and Redis connections now, not on the first /ready

// ============================================================
// COOKIE PARSER
//=============================================================
app.use(cookieParser())

// ============================================================
// API ROUTES
// ============================================================
// Tier 1 scope gate (config/scope.js): the later-tier routers below (web login and wallet,
// growth, courses, inference, SME, API v1) answer 404 unless LATER_TIER_FEATURES_ENABLED is
// exactly "true". Admin, /api/keys (admin key), the Paystack webhook and health are not gated.
app.use(LATER_TIER_API_PATHS, laterTierGate)
app.use('/api/inference', inferenceRouter)
app.use('/api/admin', adminRouter)
app.use('/api/keys', keysRouter)
app.use('/api/sme', smeInferenceRouter)
app.use('/api/v1', apiV1Router)
app.use('/api/docs', docsRouter)
app.use('/api/auth', authRouter)
app.use('/api/user', userRouter)
app.use('/api/courses', coursesRouter)
app.use('/api/growth', growthRouter)
app.use('/api/notifications', notificationsRouter)
app.use('/webhook', paystackRouter)
app.use('/api/wallet', walletRouter)



// ============================================================
// DEVELOPER PORTAL
// ============================================================
app.get('/developers', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'developers.html'))
})

// ============================================================
// ADMIN DASHBOARD
// ============================================================
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'))
})

// ============================================================
// METRICS ENDPOINT
// ============================================================
// Admin key required (routes/metricsroute.js). /health and /ready stay public.
app.use(metricsRouter)
//===============================================================
// LANDING PAGE ROUTE
//===============================================================
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'))
})

app.get('/dashboard', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'dashboard.html'))
})


app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'))
})

app.get('/signup', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'signup.html'))
})

app.get('/school', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'school.html'))
})

app.get('/learn', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'learn.html'))
})

app.get('/ambassador', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'ambassador.html'))
})

app.get('/leaderboard', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'leaderboard.html'))
})

// Seeding inserts rows, so it is off by default: a deploy must not change production data.
// Set SEED_ON_BOOT=true for one deploy to seed an empty database. A seed failure (for
// example a table that does not exist yet) is logged and never stops the app from booting.
const SEED_ON_BOOT = process.env.SEED_ON_BOOT === 'true'
if (SEED_ON_BOOT) {
  try { await seedCourses() } catch (err) { console.error('Course seed skipped:', err.message) }
}

// ============================================================
// GLOBAL ERROR HANDLER
// ============================================================
app.use((err, req, res, next) => {
  // A body that is not valid JSON is the caller's mistake, not a server error: express.json()
  // marks it entity.parse.failed with status 400. Answer 400 in plain words; never echo
  // the parser's message (it quotes the body).
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'The request body is not valid JSON.' })
  }
  const requestLog = logger.child({ path: req.path, method: req.method })
  requestLog.error('Unhandled API error', { error: err.message, stack: err.stack })

  res.status(500).json({
    error: 'Internal server error',
    correlationId: requestLog.correlationId
  })
})

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled rejection', { reason: String(reason) })
})

process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception', { error: error.message, stack: error.stack })
})

// Paystack webhooks are handled only by routes/paystack.js (mounted at /webhook above).
// A second, older handler used to sit here. It never ran (the router answers first) and
// credited wallets without the ledger. The job-debit snippet once pasted here is now the
// hold taken at job creation (services/billing.js).

// ============================================================
// BULLMQ QUEUE
// ============================================================
const gpuQueue = new Queue('gpu-provisioning', {
  connection: createBullConnection()
})

// ============================================================
// BULLMQ WORKER – one worker for the queue, routed by job name
// ------------------------------------------------------------
// There used to be two Workers on this one queue. BullMQ hands each job to whichever
// worker is free, so a 'provision-gpu' job taken by the metering worker was marked done
// without provisioning, and a 'meter-usage' job taken by the main worker ran the
// provisioning path again. One worker now dispatches by name.
// ============================================================
const worker = new Worker('gpu-provisioning', async (job) => {
  console.log(`🚀 Queue job ${job.id}: ${job.name}`)

  // Scope gate (config/scope.js): later-tier queue work (inference: a RunPod pod per prompt,
  // never stopped) does not run while the flag is off, so no pod is created. Such jobs never
  // took a hold, so there is nothing to refund. GPU provisioning and metering are not affected.
  if (isLaterTierQueueJob(job) && !laterTiersEnabled()) {
    const { jobId, userId } = job.data || {}
    if (jobId) {
      // Only an inference row can be failed here, never a GPU job (which holds the customer's money).
      await prisma.job.updateMany({
        where: { id: jobId, status: 'pending', jobType: 'inference' },
        data: { status: 'failed', lastError: 'Not available yet (Tier 1 scope gate)', failedAt: new Date() }
      })
    }
    console.log(`⏭️ Queue job ${job.id} (${job.name}): later-tier work refused by the scope gate; no pod created`)
    if (userId) { try { await sendToUser(userId, NOT_AVAILABLE_BOT) } catch {} }
    return { skipped: 'later-tier' }
  }

  if (job.name === 'meter-usage') {
    return handleMeterJob(job.data, gpuQueue, job.data.attempt || 0)
  }

  if (job.name === 'provision-gpu' && job.data.jobType !== 'inference') {
    return handleProvisionJob(job.data, gpuQueue)
  }

  // A name the worker does not know used to fall through to the inference path. Refuse it
  // instead, without any database write: nothing is failed, refunded or provisioned.
  if (!(job.name === 'provision-gpu' && job.data?.jobType === 'inference')) {
    throw new Error(`Unknown queue job: ${job.name} (not handled by this worker)`)
  }

  // --------------------------------------------------------
  // INFERENCE JOB (unchanged behaviour; billed per token after the run)
  // --------------------------------------------------------
  const { jobId, gpuType, userId, userTelegramId, prompt } = job.data
  try {
    await prisma.job.update({ where: { id: jobId }, data: { status: 'provisioning' } })
    const { deployInferencePod, runInference, deductInferenceCredits } = await import('./services/inference.js')

    const result = await deployInferencePod('nemotron-nano', gpuType)
    await prisma.job.update({
      where: { id: jobId },
      data: { status: 'running', providerJobId: result.id, endpoint: result.endpoint, prompt, startedAt: new Date() }
    })

    const inferenceResult = await runInference(result.endpoint, prompt)
    await deductInferenceCredits(userId, inferenceResult.tokens, `infer_${jobId}`)

    await prisma.job.update({ where: { id: jobId }, data: { status: 'completed', completedAt: new Date() } })

    inferenceRequests.inc({ model: 'nemotron-nano', source: 'telegram', status: 'success' })
    inferenceTokens.inc({ model: 'nemotron-nano', source: 'telegram' }, inferenceResult.tokens)
    revenueTotal.inc({ source: 'inference' }, inferenceResult.tokens * 0.002)

    await sendToUser(userId,
      `🧠 *Inference Result*\n\n${inferenceResult.text}\n\n` +
      `📊 Tokens: ${inferenceResult.tokens}\n` +
      `💰 Cost: ₦${(inferenceResult.tokens * 0.002).toFixed(2)}`
    )
    return { success: true }
  } catch (err) {
    console.error(`❌ Inference job ${jobId} failed:`, err)
    await prisma.job.updateMany({ where: { id: jobId, status: { in: ['provisioning', 'running'] } }, data: { status: 'failed', lastError: err.message, failedAt: new Date() } })
    throw err
  }
}, {
  connection: createBullConnection(),
  concurrency: 10
})


// ============================================================
// START TELEGRAM BOT
// ============================================================
// bot.launch() in Telegraf 4.16 resolves only when polling STOPS, so awaiting it blocked
// everything below (job poller, app.listen) forever. The onLaunch callback runs once the
// bot is connected; a rejected launch (bad token, network) still exits the process.
// Only one instance may poll Telegram (see services/botlock.js). Waiting for the lock
// happens in the background so the HTTP server and health check start immediately.
let bot
let releaseBotLock = null
try {
  bot = await initTelegramBot(process.env.TELEGRAM_BOT_TOKEN, process.env.REDIS_URL, gpuQueue)
  acquireBotLock()
    .catch(err => {
      // The lock is the first thing that needs Redis, so an unreachable REDIS_URL shows up here.
      console.error(`Could not take the Telegram poller lock (check REDIS_URL is reachable): ${err.message}`)
      process.exit(1)
    })
    .then(release => {
      releaseBotLock = release
      return bot.launch(() => console.log("✅ VoltCore Telegram bot active."))
    })
    .catch(err => {
      console.error('Telegram bot stopped with an error:', err)
      process.exit(1)
    })
} catch (err) {
  console.error('Telegram bot start failed:', err)
  process.exit(1)
}

// ============================================================
// START WHATSAPP BOT (OPTIONAL)
// ============================================================
if (process.env.WHATSAPP_ENABLED === 'true') {
  try {
    await initWhatsAppBot(gpuQueue)
    console.log("✅ WhatsApp bot initializing...")
  } catch (err) {
    console.warn("⚠️ WhatsApp bot failed to start:", err.message)
  }
} else {
  console.log("ℹ️ WhatsApp bot disabled (set WHATSAPP_ENABLED=true to enable)")
}

// ============================================================
// START JOB POLLER
// ============================================================
startJobPoller(gpuQueue)

// Session cleanup every hour
setInterval(async () => {
  try {
    const cleaned = await cleanupSessions()
    if (cleaned > 0) console.log(`🧹 Cleaned ${cleaned} sessions`)
  } catch (err) {
    console.error('Session cleanup error:', err.message)
  }
}, 60 * 60 * 1000)

// ============================================================
// BACKGROUND JOB HEALTH TRACKING
// ============================================================
const jobHealth = {
  worker: { lastRun: null, errors: 0 },
  jobPoller: { lastRun: null, errors: 0 }
}

worker.on('completed', () => { jobHealth.worker.lastRun = new Date() })
worker.on('failed', (job, err) => {
  jobHealth.worker.errors++
  console.error(`Queue job ${job?.id} (${job?.name}) failed: ${err?.message}`)
})
worker.on('error', err => console.error('Queue worker error:', err.message))

app.get('/health/jobs', (req, res) => res.json(jobHealth))

// ============================================================
// EXPRESS SERVER
// ============================================================
const PORT = process.env.PORT || 3000

startCreditExpiryJob()
startTopupReminders()
startFxRefreshJob() // hourly USD→NGN rate into the Redis cache (no database writes)
// TODO(gap): module never written; see imports at the top of this file.
// startNightlyReconciliation()
startGrowthTracking()

app.listen(PORT, () => {
  console.log(`VoltCore server on port ${PORT}`)
  console.log(`Admin dashboard: http://localhost:${PORT}/admin`)
})

// Seed default models (opt-in, see SEED_ON_BOOT above)
if (SEED_ON_BOOT) {
  try { await seedModels() } catch (err) { console.error('Model seed skipped:', err.message) }
}

// ============================================================
// EXPORT QUEUE (for admin routes & poller)
// ============================================================
export { gpuQueue }



// ============================================================
// GRACEFUL SHUTDOWN
// ============================================================
const shutdown = async () => {
  console.log("Shutting down...")
  await worker.close()
  await gpuQueue.close()
  try { bot?.stop() } catch {}
  await releaseBotLock?.()
  await prisma.$disconnect()
  process.exit(0)
}

process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)