// ============================================================
// Tier 1 scope gate (docs/VOLTCORE_AGENT_BRIEF.md §3, CLAUDE.md).
//
// ONE flag, OFF unless LATER_TIER_FEATURES_ENABLED is exactly "true". While it is off,
// every out-of-scope surface that credits a wallet, creates provider pods, or registers /
// logs in a web user is unreachable:
//   - HTTP:     the routers under LATER_TIER_API_PATHS answer 404 in plain words before
//               they run (index.js mounts the gate in front of them).
//   - Telegram: the commands in LATER_TIER_COMMANDS reply "not available yet" and do
//               nothing else (laterTierBotGate, used by bot/telegram.js).
//   - Queue:    later-tier queue jobs (inference: one RunPod pod per prompt, never stopped)
//               are refused without creating a pod (isLaterTierQueueJob, used by index.js).
//
// Why: the 2026-12-22 baseline found that these surfaces, built ahead of their tier, let any
// account credit itself any amount (growth routes), let any Telegram user start RunPod pods
// that are never stopped (/infer, inference API), and let login take a filter object.
//
// Nothing is deleted: the code stays for its tier. Tier 1 is NOT behind this gate:
// Telegram /start, GPU menu and purchase, /topup, /balance, /transactions, /jobs, /status,
// /canceljob, /activejobs, /cancelall, /cancel, /invoices, /language; the Paystack webhook;
// /api/admin/* and /api/keys (admin key); /metrics; /health; /ready.
// ============================================================

export const LATER_TIER_FLAG = 'LATER_TIER_FEATURES_ENABLED'

/** Read at call time, so a test (or a restart with the variable set) changes it. */
export function laterTiersEnabled(env) {
  const value = env ? env[LATER_TIER_FLAG] : process.env[LATER_TIER_FLAG]
  return value === 'true'
}

export const NOT_AVAILABLE_HTTP = 'This feature is not available yet.'
export const NOT_AVAILABLE_BOT = 'This feature is not available yet. Use /start to rent a GPU, or /topup to add funds.'

/** API prefixes switched off while the flag is off. Express matches each prefix and its sub-paths. */
export const LATER_TIER_API_PATHS = [
  '/api/auth',          // web registration and login: Telegram is the only identity in Tier 1
  '/api/user',          // web account (jobs, wallet, invoices, referrals, cancel)
  '/api/wallet',        // web top-up and history: Telegram /topup is the only top-up path
  '/api/notifications', // web notifications and push subscriptions
  '/api/growth',        // ambassadors and workshops: credited whatever amount was sent
  '/api/courses',       // AI School: lesson completion credits the wallet
  '/api/inference',     // one RunPod pod per request, never stopped
  '/api/sme',           // SME inference: the same pod path
  '/api/v1'             // public API v1 (SME inference)
]

/** Express middleware mounted in front of LATER_TIER_API_PATHS. */
export function laterTierGate(req, res, next) {
  if (laterTiersEnabled()) return next()
  res.status(404).json({ error: NOT_AVAILABLE_HTTP })
}

/** Telegram commands switched off while the flag is off. */
export const LATER_TIER_COMMANDS = new Set([
  'infer',                       // RunPod pod per prompt, no hold, never stopped
  'newkey', 'apikeys',           // keys for the inference API
  'finetune', 'train', 'models', // fine-tuning (A100 pod) and the model registry
  'sme', 'newsme', 'upload',     // SME onboarding and dataset upload
  'redeem', 'referral'           // referral codes: /redeem credits the wallet
])

/** "/infer@bot_name some text" -> "infer"; anything that is not a command -> null. */
export function commandName(text) {
  if (typeof text !== 'string') return null
  const m = text.match(/^\/([A-Za-z0-9_]+)(?:@\w+)?(?:\s|$)/)
  return m ? m[1].toLowerCase() : null
}

/**
 * Telegraf middleware. Registered after the session and user middleware, before every
 * command, so a gated command never reaches its handler. Also clears the "next message is
 * an inference prompt / a dataset" session flags a user may still have from before the
 * gate, so a plain text, voice note or file cannot trigger those flows either.
 */
export async function laterTierBotGate(ctx, next) {
  if (laterTiersEnabled()) return next()
  if (ctx.session?.awaitingInferencePrompt) ctx.session.awaitingInferencePrompt = false
  if (ctx.session?.awaitingUploadSmeId) ctx.session.awaitingUploadSmeId = null
  const name = commandName(ctx.message?.text)
  if (name && LATER_TIER_COMMANDS.has(name)) return ctx.reply(NOT_AVAILABLE_BOT)
  if (ctx.message?.document) return ctx.reply(NOT_AVAILABLE_BOT) // dataset upload is SME-only
  return next()
}

/**
 * True for queue work outside Tier 1. The worker's Tier 1 jobs are 'meter-usage' and
 * 'provision-gpu' for GPU jobs; everything else it would run is the inference path.
 */
export function isLaterTierQueueJob(job) {
  if (job?.name === 'meter-usage') return false
  if (job?.name === 'provision-gpu' && job?.data?.jobType !== 'inference') return false
  return true
}
