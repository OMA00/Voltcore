#!/usr/bin/env node
// ============================================================
// npm run audit:env — which environment variables are set in the local .env?
//
// NAMES ONLY. This script never prints a value or any part of one (no prefixes, no
// lengths, no hosts). Derived checks are reported as words: "test"/"live", "local"/"remote",
// "ok"/"too short", "on"/"off".
//
// It reads the local .env file and the source code. It never connects to a database,
// Redis or any API, and it ignores the shell environment (so what it reports is the file).
//
// The list of names comes from scanning src/ and scripts/ for env reads, so it cannot drift
// from the code: a name the code reads but CLASSIFICATION below does not know is reported
// as unclassified, and test/auditenv.test.js fails until someone classifies it.
//
// Exit 1 only if a REQUIRED name is missing or a safety check fails. Warnings never fail.
// ============================================================
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import dotenv from 'dotenv'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SELF = fileURLToPath(import.meta.url)

// level: required (app exits or a core path breaks without it), recommended (works, but
// something real goes wrong), optional (has a safe default), platform (Railway sets it),
// tooling (local test scripts only), planned (CLAUDE.md wants it; code does not read it yet).
export const CLASSIFICATION = {
  // ---- required
  TELEGRAM_BOT_TOKEN: { level: 'required', why: 'app exits at boot without it' },
  DATABASE_URL: { level: 'required', why: 'app exits at boot without it', check: 'url' },
  REDIS_URL: { level: 'required', why: 'app exits at boot without it', check: 'url' },
  JWT_SECRET: { level: 'required', why: 'production refuses to start without it', check: 'jwt' },
  PAYSTACK_SECRET_KEY: { level: 'required', why: 'top-ups and webhook signature checks fail', check: 'paystack' },
  ADMIN_API_KEY: { level: 'required', why: '/admin and /metrics refuse everyone', check: 'adminKey' },
  RUNPOD_API_KEY: { level: 'required', why: 'no pod can be deployed' },
  // ---- recommended
  ADMIN_TELEGRAM_IDS: { level: 'recommended', why: 'failure alerts reach no one' },
  BASE_URL: { level: 'recommended', why: 'web top-up returns to localhost' },
  NODE_ENV: { level: 'recommended', why: 'cookies not marked secure; dev error detail', check: 'nodeEnv' },
  // ---- optional (safe default or feature switch)
  ADMIN_WRITE_ROUTES_ENABLED: { level: 'optional', why: 'admin writes off unless exactly true', check: 'flag' },
  WHATSAPP_ENABLED: { level: 'optional', why: 'WhatsApp bridge off unless exactly true', check: 'flag' },
  SEED_ON_BOOT: { level: 'optional', why: 'seeding off unless exactly true', check: 'flag' },
  LATER_TIER_FEATURES_ENABLED: { level: 'optional', why: 'later-tier features (web login, growth, courses, inference, SME, API v1) off unless exactly true', check: 'flag' },
  RATE_LIMIT_PER_MINUTE: { level: 'optional', why: 'default 60 per minute per address' },
  LOG_LEVEL: { level: 'optional', why: 'default info' },
  TELEGRAM_API_ROOT: { level: 'optional', why: 'default is the real Telegram API' },
  RUNPOD_API_URL: { level: 'optional', why: 'default is the real RunPod API' },
  RUNPOD_TIMEOUT_MS: { level: 'optional', why: 'default 30000' },
  VAST_API_KEY: { level: 'optional', why: 'Vast.ai provider unused without it' },
  VAST_API_URL: { level: 'optional', why: 'default is the real Vast.ai API' },
  VAST_TIMEOUT_MS: { level: 'optional', why: 'default 30000' },
  FX_PRIMARY_URL: { level: 'optional', why: 'default public rate feed' },
  FX_FALLBACK_URL: { level: 'optional', why: 'default public rate feed' },
  HF_TOKEN: { level: 'optional', why: 'only for gated Hugging Face models' },
  VAPID_PUBLIC_KEY: { level: 'optional', why: 'web push off without it' },
  VAPID_PRIVATE_KEY: { level: 'optional', why: 'web push off without it' },
  VAPID_EMAIL: { level: 'optional', why: 'default noreply address' },
  OPENAI_API_KEY: { level: 'optional', why: 'voice-note transcription off without it' },
  WHISPER_ENDPOINT: { level: 'optional', why: 'default localhost' },
  // ---- set by the platform
  PORT: { level: 'platform', why: 'Railway sets it; default 3000' },
  RAILWAY_ENVIRONMENT: { level: 'platform', why: 'Railway sets it' },
  RAILWAY_ENVIRONMENT_NAME: { level: 'platform', why: 'Railway sets it' },
  // ---- local tooling only
  TEST_DATABASE_URL: { level: 'tooling' },
  TEST_REDIS_URL: { level: 'tooling' },
  TEST_BASE_URL: { level: 'tooling' },
  SMOKE_DATABASE_URL: { level: 'tooling' },
  SMOKE_REDIS_URL: { level: 'tooling' },
  SMOKE_PORT: { level: 'tooling' },
  SMOKE_VERBOSE: { level: 'tooling' },
  ALLOW_ANY_NODE: { level: 'tooling' },
  // ---- planned
  RUNPOD_DEFAULT_IMAGE: { level: 'planned', why: 'code still hardcodes the pod image; DEBT in docs/day24-prep.md' }
}

// JWT secrets used by npm test and npm run smoke. Never acceptable for a real server.
export const FAKE_JWT_SECRETS = ['test-fake-jwt-secret', 'smoke-fake-jwt-secret']

const DIRECT = /process\.env\.([A-Z_][A-Z0-9_]*)|process\.env\[\s*['"]([A-Z_][A-Z0-9_]*)['"]\s*\]/g
const INDIRECT_READ = /process\.env\[\s*[A-Za-z_$][\w$]*\s*\]/
const QUOTED_NAME = /['"]([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)['"]/g

function jsFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...jsFiles(full))
    else if (entry.endsWith('.js') || entry.endsWith('.mjs')) out.push(full)
  }
  return out
}

/**
 * Env names the code reads. Direct reads (process.env.NAME / ['NAME']) always count.
 * Files that read process.env[someVariable] (e.g. a REQUIRED_ENV list or WRITES_FLAG
 * constant) also contribute their quoted NAME_LIKE literals, but only names already in
 * CLASSIFICATION, so ordinary constants such as 'NOT_FOUND' are not mistaken for env names.
 */
export function scanCodeNames(root = ROOT) {
  const names = new Set()
  for (const file of [...jsFiles(path.join(root, 'src')), ...jsFiles(path.join(root, 'scripts'))]) {
    if (path.resolve(file) === SELF) continue
    const src = readFileSync(file, 'utf8')
    for (const m of src.matchAll(DIRECT)) names.add(m[1] || m[2])
    if (INDIRECT_READ.test(src)) {
      for (const m of src.matchAll(QUOTED_NAME)) if (CLASSIFICATION[m[1]]) names.add(m[1])
    }
  }
  return names
}

const LOCAL_HOSTS = new Set(['localhost', '::1', '[::1]', '0.0.0.0'])
function isLocalHost(hostname) {
  return LOCAL_HOSTS.has(hostname) || /^127\.\d+\.\d+\.\d+$/.test(hostname)
}

// Each check returns { text, fail?, warn? }. text is words only, never value-derived characters.
const CHECKS = {
  url(v) {
    let host
    try { host = new URL(v).hostname } catch { return { text: 'not a valid URL', fail: true } }
    if (!host) return { text: 'URL has no host', fail: true }
    return { text: isLocalHost(host) ? 'host: local' : 'host: remote' }
  },
  paystack(v) {
    if (v.startsWith('sk_test_')) return { text: 'mode: test' }
    if (v.startsWith('sk_live_')) return { text: 'mode: live' }
    return { text: 'not a Paystack secret key (expected sk_test_ or sk_live_)', fail: true }
  },
  adminKey(v) {
    const longEnough = v.length >= 32
    const ascii = /^[\x21-\x7e]+$/.test(v)
    const text = `length ${longEnough ? 'ok (32+)' : 'too short (under 32)'}, ${ascii ? 'printable ASCII' : 'has non-ASCII, space or control characters'}`
    return { text, fail: !longEnough || !ascii }
  },
  jwt(v) {
    if (FAKE_JWT_SECRETS.includes(v)) return { text: 'is the fake npm test/smoke secret', fail: true }
    if (v.length < 32) return { text: 'too short (under 32)', fail: true }
    return { text: 'length ok (32+)' }
  },
  flag(v) {
    if (v === 'true') return { text: 'on' }
    return { text: "off (set, but not exactly 'true')", warn: true }
  },
  nodeEnv(v) {
    return v === 'production' ? { text: 'production' } : { text: 'not production', warn: true }
  }
}

const SECTIONS = [
  ['required', 'REQUIRED'],
  ['recommended', 'RECOMMENDED'],
  ['optional', 'OPTIONAL'],
  ['platform', 'PLATFORM (Railway sets these)'],
  ['planned', 'PLANNED (code does not read these yet)']
]

/**
 * Pure: build the report from an env object (already parsed from .env) and the scanned names.
 * @returns {{ lines: string[], exitCode: number, failures: number, warnings: number }}
 */
export function auditEnv(env, codeNames, { source = '.env' } = {}) {
  const isSet = n => typeof env[n] === 'string' && env[n] !== ''
  const lines = [`VoltCore env audit: ${source} (names only; values are never printed)`, '']
  let failures = 0, warnings = 0

  const known = new Set([...codeNames].filter(n => CLASSIFICATION[n]))
  for (const [n, c] of Object.entries(CLASSIFICATION)) if (c.level === 'planned') known.add(n)
  const width = Math.max(...[...known].map(n => n.length)) + 2

  for (const [level, title] of SECTIONS) {
    const names = [...known].filter(n => CLASSIFICATION[n].level === level).sort()
    if (!names.length) continue
    lines.push(title)
    for (const n of names) {
      const c = CLASSIFICATION[n]
      let icon, detail
      if (!isSet(n)) {
        if (level === 'required') { icon = '❌'; failures++ } else if (level === 'recommended') { icon = '⚠️ '; warnings++ } else icon = '· '
        detail = `missing${c.why ? `  (${c.why})` : ''}`
      } else {
        const r = c.check ? CHECKS[c.check](env[n]) : null
        if (r?.fail) { icon = '❌'; failures++ } else if (r?.warn) { icon = '⚠️ '; warnings++ } else icon = '✅'
        detail = r ? `set   ${r.text}` : 'set'
      }
      lines.push(`  ${icon} ${n.padEnd(width)}${detail}`)
    }
    lines.push('')
  }

  const tooling = [...known].filter(n => CLASSIFICATION[n].level === 'tooling').sort()
  if (tooling.length) lines.push(`TOOLING (local test scripts only, not needed on Railway): ${tooling.join(', ')}`, '')

  const unclassified = [...codeNames].filter(n => !CLASSIFICATION[n]).sort()
  if (unclassified.length) {
    warnings += unclassified.length
    lines.push(`⚠️  Read by the code but not classified in scripts/audit-env.js: ${unclassified.join(', ')}`, '')
  }

  const unused = Object.keys(env).filter(n => !codeNames.has(n) && !CLASSIFICATION[n]).sort()
  if (unused.length) {
    warnings += unused.length
    lines.push(`⚠️  In ${source} but never read by the code (typo or leftover?): ${unused.join(', ')}`, '')
  }

  lines.push(failures
    ? `❌ FAILED: ${failures} problem(s) above (required name missing or a safety check failed). ${warnings} warning(s).`
    : `✅ PASSED with ${warnings} warning(s).`)
  return { lines, exitCode: failures ? 1 : 0, failures, warnings }
}

function main() {
  // --file is for the test suite (fake .env files). Default: the repo's local .env.
  const i = process.argv.indexOf('--file')
  const file = i > -1 ? path.resolve(process.argv[i + 1] || '') : path.join(ROOT, '.env')
  let env = {}
  let source = path.relative(process.cwd(), file) || '.env'
  if (existsSync(file)) env = dotenv.parse(readFileSync(file))
  else source += ' (file not found: every name counts as missing)'
  const { lines, exitCode } = auditEnv(env, scanCodeNames(ROOT), { source })
  console.log(lines.join('\n'))
  process.exit(exitCode)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main()
