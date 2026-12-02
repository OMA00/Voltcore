#!/usr/bin/env node
/**
 * ================================================================================
 *   ⚠️  THIS SPENDS REAL MONEY ON YOUR RUNPOD ACCOUNT  ⚠️
 * ================================================================================
 * Live RunPod check: create ONE small pod, wait until it is RUNNING, confirm it stays
 * up for 30 seconds, then terminate it and confirm it is gone.
 *
 * It refuses to run without --confirm.
 *
 * Usage:
 *   node scripts/runpod-live-test.js --confirm --env-file .env.runpod-live [--gpu 3090] [--max-usd-per-hour 0.50] [--max-minutes 10]
 *
 * Safety rules built in:
 *   - Reads ONLY RUNPOD_API_KEY (and RUNPOD_API_URL if set). With --env-file, from that
 *     file alone (it must be gitignored; the dev .env is never opened). Without it, from
 *     the environment or .env. Nothing else is read.
 *   - Pod name: voltcore-test-<timestamp>, so it is easy to spot in the RunPod dashboard.
 *   - Only small GPUs (3090, 4090). A100 is refused.
 *   - Cost cap: if RunPod's price per hour is above --max-usd-per-hour, or RunPod does not
 *     report a price, the pod is terminated immediately.
 *   - Time limit: when --max-minutes is reached, cleanup starts whatever step is running.
 *   - Cleanup always runs: normal end, failure, Ctrl+C (SIGINT), SIGTERM, or a crash. It
 *     retries termination and then confirms the pod is gone (not listed AND status 404).
 *     "terminated" is printed only after that confirmation.
 *   - If a create call gets no clear answer, the pod is looked up by name and cleaned up.
 *   - Never prints the API key, raw error objects, SSH details or passwords.
 *
 * Keep the RunPod dashboard open while it runs. If the script ever says it could NOT
 * confirm termination, terminate the named pod in the dashboard yourself.
 */
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ALLOWED_GPUS = ['3090', '4090']
const POLL_MS = 10_000
const MAX_WAIT_RUNNING_MS = 5 * 60_000
const STABILITY_MS = 30_000
const CONFIRM_GONE_MS = 60_000

// ---------------- arguments ----------------
const args = process.argv.slice(2)
const flag = name => args.includes(name)
const value = (name, fallback) => {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

const GPU = value('--gpu', '3090')
const MAX_USD_PER_HOUR = Number(value('--max-usd-per-hour', '0.50'))
const MAX_MINUTES = Number(value('--max-minutes', '10'))

console.log('\n⚠️  RunPod LIVE test: this creates a real pod and SPENDS REAL MONEY.')
if (!flag('--confirm')) {
  console.log('   Nothing was created. Re-run with --confirm to proceed.\n')
  process.exit(2)
}
if (!ALLOWED_GPUS.includes(GPU)) {
  console.log(`   GPU "${GPU}" is not allowed for this test. Use one of: ${ALLOWED_GPUS.join(', ')}.\n`)
  process.exit(2)
}
if (!(MAX_USD_PER_HOUR > 0) || MAX_USD_PER_HOUR > 2) {
  console.log('   --max-usd-per-hour must be above 0 and at most 2.\n')
  process.exit(2)
}
if (!(MAX_MINUTES > 0) || MAX_MINUTES > 30) {
  console.log('   --max-minutes must be above 0 and at most 30.\n')
  process.exit(2)
}

// ---------------- load only the names this script needs ----------------
// With --env-file <path>: that file is the ONLY source. Both names are cleared from the
// environment first, the dev .env is never opened, and the file must be gitignored.
// If the file has no RUNPOD_API_URL, runpod.js uses its default (https://rest.runpod.io/v1).
const NEEDED = ['RUNPOD_API_KEY', 'RUNPOD_API_URL']
const ENV_FILE = value('--env-file', null)
function loadNames(file, { override }) {
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/)
    if (!m || !NEEDED.includes(m[1]) || (!override && process.env[m[1]])) continue
    process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2')
  }
}
if (ENV_FILE) {
  const file = path.resolve(ROOT, ENV_FILE)
  const ignored = spawnSync('git', ['check-ignore', '-q', file], { cwd: ROOT })
  if (ignored.status !== 0) {
    console.log(`   ${ENV_FILE} is not gitignored (or git is unavailable). Refusing to read a key from it. Nothing was created.\n`)
    process.exit(2)
  }
  for (const n of NEEDED) delete process.env[n]
  try { loadNames(file, { override: true }) } catch {
    console.log(`   Could not read ${ENV_FILE}. Nothing was created.\n`)
    process.exit(2)
  }
  console.log(`   Credentials from ${ENV_FILE} only (the dev .env is not read).`)
} else {
  try { loadNames(path.join(ROOT, '.env'), { override: false }) } catch { /* no .env: rely on the environment */ }
}
if (!process.env.RUNPOD_API_KEY) {
  console.log('   RUNPOD_API_KEY is not set. Nothing was created.\n')
  process.exit(2)
}

// Anything printed passes through here: no key, no objects, no long dumps.
const KEY = process.env.RUNPOD_API_KEY
function safe(text) {
  let s = String(text ?? '')
  if (KEY) s = s.split(KEY).join('***')
  return s.replace(/Bearer\s+\S+/gi, 'Bearer ***').slice(0, 300)
}
const say = msg => console.log(safe(msg))
const errText = err => safe(`${err?.code ? `[${err.code}] ` : ''}${err?.message || 'unknown error'}`)

// runpod.js reads the key when it loads, so import it only after the env is set.
const rp = await import('../src/providers/runpod.js')
for (const fn of ['provisionRunPod', 'getRunPodStatus', 'terminateRunPod', 'listRunPodPods']) {
  if (typeof rp[fn] !== 'function') {
    say(`   src/providers/runpod.js has no ${fn}(). Restore the committed version first. Nothing was created.\n`)
    process.exit(2)
  }
}

// ---------------- state + guaranteed cleanup ----------------
const POD_NAME = `voltcore-test-${Date.now()}`
let podId = null
let cleanupPromise = null
let shuttingDown = false
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function podsNamed(name) {
  const pods = await rp.listRunPodPods()
  return pods.filter(p => p.name === name).map(p => String(p.id))
}

async function confirmGone(id) {
  const until = Date.now() + CONFIRM_GONE_MS
  while (Date.now() < until) {
    try {
      const listed = (await rp.listRunPodPods()).some(p => String(p.id) === id)
      const status = await rp.getRunPodStatus(id)
      if (!listed && status?.runtimeStatus === 'NOT_FOUND') return true
    } catch (err) {
      say(`   (checking pod ${id}: ${errText(err)})`)
    }
    await sleep(5_000)
  }
  return false
}

async function doCleanup() {
  let ids = podId ? [podId] : []
  let listingWorked = false
  try {
    for (const id of await podsNamed(POD_NAME)) if (!ids.includes(id)) ids.push(id)
    listingWorked = true
  } catch (err) {
    say(`   Could not list pods during cleanup: ${errText(err)}`)
  }

  if (ids.length === 0) {
    if (listingWorked) { say(`🧹 No pod named ${POD_NAME} exists (confirmed by listing).`); return true }
    say(`❌ Could not confirm whether a pod was created. Check the RunPod dashboard for "${POD_NAME}" now.`)
    return false
  }

  let allGone = true
  for (const id of ids) {
    say(`🧹 Terminating pod ${id} (${POD_NAME})...`)
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await rp.terminateRunPod(id)
        if (r?.success) break
        say(`   Terminate attempt ${attempt} did not succeed${r?.error ? `: ${safe(r.error)}` : ''}`)
      } catch (err) {
        say(`   Terminate attempt ${attempt} failed: ${errText(err)}`)
      }
      await sleep(5_000 * attempt)
    }
    if (await confirmGone(id)) {
      say(`✅ Pod ${id} terminated (confirmed: no longer listed, status 404).`)
    } else {
      allGone = false
      say(`❌ COULD NOT CONFIRM pod ${id} is gone. Open the RunPod dashboard → Pods and terminate "${POD_NAME}" now.`)
    }
  }
  return allGone
}

function cleanup() {
  if (!cleanupPromise) cleanupPromise = doCleanup().catch(err => { say(`❌ Cleanup error: ${errText(err)}`); return false })
  return cleanupPromise
}

async function shutdown(reason, code) {
  if (shuttingDown) return
  shuttingDown = true
  say(`\n⏹️  ${reason}: cleaning up...`)
  const ok = await cleanup()
  process.exit(ok ? code : 2)
}

process.on('SIGINT', () => shutdown('Interrupted (Ctrl+C)', 130))
process.on('SIGTERM', () => shutdown('Terminated (SIGTERM)', 143))
process.on('uncaughtException', err => { say(`Unexpected error: ${errText(err)}`); shutdown('Crash', 1) })
process.on('unhandledRejection', err => { say(`Unexpected error: ${errText(err)}`); shutdown('Crash', 1) })
const deadline = setTimeout(() => shutdown(`Time limit of ${MAX_MINUTES} min reached`, 1), MAX_MINUTES * 60_000)

// ---------------- the test ----------------
async function main() {
  say(`   GPU ${GPU} · cost cap $${MAX_USD_PER_HOUR}/h · time limit ${MAX_MINUTES} min`)
  say(`   Worst case spend ≈ $${(MAX_USD_PER_HOUR * MAX_MINUTES / 60).toFixed(2)} (plus RunPod's minimums)\n`)

  // Pre-flight: the key works, and no test pod is left over from an earlier run.
  const leftovers = (await rp.listRunPodPods()).filter(p => String(p.name || '').startsWith('voltcore-test-'))
  if (leftovers.length > 0) {
    say(`❌ Found ${leftovers.length} earlier test pod(s): ${leftovers.map(p => `${p.name} (${p.id})`).join(', ')}.`)
    say('   Terminate them in the dashboard first. Nothing new was created.')
    return false
  }

  say(`📦 Step 1: creating pod ${POD_NAME}...`)
  let pod
  try {
    pod = await rp.provisionRunPod(GPU, 1, { podName: POD_NAME, gpuCount: 1, containerDiskGb: 5 })
    podId = String(pod.id)
    say(`   Created pod ${podId}`)
  } catch (err) {
    say(`   Create failed: ${errText(err)}`)
    if (err?.ambiguous) {
      say('   The outcome is unknown, so checking for the pod by name...')
      try {
        const ids = await podsNamed(POD_NAME)
        if (ids.length) { podId = ids[0]; say(`   Found pod ${podId}; it will be cleaned up.`) }
      } catch (e) { say(`   Lookup failed: ${errText(e)}`) }
    }
    return false
  }

  // Cost cap
  let price = Number(pod.costPerHourUSD)
  if (!(price > 0)) {
    try { price = Number((await rp.getRunPodStatus(podId))?.costPerHourUSD) } catch {}
  }
  if (!(price > 0)) { say('❌ RunPod did not report a price for this pod. Stopping it to stay within the cap.'); return false }
  if (price > MAX_USD_PER_HOUR) { say(`❌ Price $${price}/h is above the cap of $${MAX_USD_PER_HOUR}/h. Stopping it now.`); return false }
  say(`   Price $${price}/h (within the cap)`)

  say('\n⏳ Step 2: waiting for RUNNING...')
  const until = Date.now() + MAX_WAIT_RUNNING_MS
  let running = false
  while (Date.now() < until && !shuttingDown) {
    await sleep(POLL_MS)
    const s = await rp.getRunPodStatus(podId)
    say(`   status: ${s?.status || 'unknown'}`)
    if (s?.status === 'RUNNING') { running = true; break }
    if (s?.status === 'EXITED' || s?.status === 'TERMINATED') { say('❌ The pod stopped by itself.'); return false }
  }
  if (!running) { say('❌ The pod did not reach RUNNING in time.'); return false }
  say('   RUNNING (connection details are not printed)')

  say('\n🔄 Step 3: checking it stays up for 30 seconds...')
  await sleep(STABILITY_MS)
  const again = await rp.getRunPodStatus(podId)
  if (again?.status !== 'RUNNING') { say(`❌ After 30s the status is ${again?.status || 'unknown'}.`); return false }
  say('   Still RUNNING')
  return true
}

let passed = false
try {
  passed = await main()
} catch (err) {
  say(`❌ ${errText(err)}`)
} finally {
  if (!shuttingDown) {
    clearTimeout(deadline)
    const clean = await cleanup()
    if (passed && clean) say('\n🎉 Test PASSED and the pod is confirmed gone.\n')
    else if (clean) say('\nTest did NOT pass. Any pod it created is confirmed gone.\n')
    else say('\n❌ Test did NOT pass and cleanup could NOT be confirmed. Check the RunPod dashboard now.\n')
    process.exitCode = passed && clean ? 0 : clean ? 1 : 2
  }
}
