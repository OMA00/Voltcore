import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { CLASSIFICATION, scanCodeNames } from '../scripts/audit-env.js'

// Random secret material, new every run. The output must contain none of it, not even
// a 6-character piece. (Fixed parts like "sk_live_" or "postgresql://" are not secret.)
const tokens = []
const tok = () => { const t = crypto.randomBytes(12).toString('hex'); tokens.push(t); return t }

function runAudit(lines) {
  const dir = mkdtempSync(path.join(tmpdir(), 'auditenv-'))
  const file = path.join(dir, '.env')
  writeFileSync(file, lines.join('\n'))
  try {
    const r = spawnSync(process.execPath, ['scripts/audit-env.js', '--file', file], { encoding: 'utf8' })
    return { status: r.status, out: (r.stdout || '') + (r.stderr || ''), values: lines.map(l => l.slice(l.indexOf('=') + 1)) }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

function assertNoValueLeak(out, values) {
  // Whole-value check for every value that carries secret material (plain words such as
  // "production" or "true" are allowed to appear: the report says "production" and "on").
  for (const v of values.filter(v => tokens.some(t => v.includes(t.slice(0, 10))))) {
    assert.ok(!out.includes(v), 'a whole value appeared in the output')
  }
  for (const t of tokens) {
    for (let i = 0; i + 6 <= t.length; i++) {
      assert.ok(!out.includes(t.slice(i, i + 6)), 'a fragment of a secret value appeared in the output')
    }
  }
}

test('good env: passes, reports words only, never a value or fragment', () => {
  const r = runAudit([
    `TELEGRAM_BOT_TOKEN=123456:${tok()}`,
    `DATABASE_URL=postgresql://${tok()}:${tok()}@${tok()}.example.net:5432/${tok()}`,
    `REDIS_URL=redis://default:${tok()}@127.0.0.1:6379`,
    `JWT_SECRET=${tok()}${tok()}`,
    `PAYSTACK_SECRET_KEY=sk_live_${tok()}`,
    `ADMIN_API_KEY=${tok()}${tok()}`,
    `RUNPOD_API_KEY=rpa_${tok()}`,
    `ADMIN_TELEGRAM_IDS=${tok()}`,
    `BASE_URL=https://${tok()}.up.railway.app`,
    'NODE_ENV=production',
    'ADMIN_WRITE_ROUTES_ENABLED=true',
    `OPENAI_API_KEY=sk-${tok()}`
  ])
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /PAYSTACK_SECRET_KEY\s+set\s+mode: live/)
  assert.match(r.out, /DATABASE_URL\s+set\s+host: remote/)
  assert.match(r.out, /REDIS_URL\s+set\s+host: local/)
  assert.match(r.out, /ADMIN_API_KEY\s+set\s+length ok \(32\+\), printable ASCII/)
  assert.match(r.out, /ADMIN_WRITE_ROUTES_ENABLED\s+set\s+on/)
  assert.doesNotMatch(r.out, /example\.net|railway\.app|127\.0\.0\.1|5432|6379/)
  assertNoValueLeak(r.out, r.values)
})

test('failed safety checks exit 1 and still print no value or fragment', () => {
  const r = runAudit([
    `TELEGRAM_BOT_TOKEN=${tok()}`,
    `DATABASE_URL=not a url ${tok()}`,
    `REDIS_URL=redis://${tok()}.internal:6379`,
    'JWT_SECRET=test-fake-jwt-secret',
    `PAYSTACK_SECRET_KEY=pk_live_${tok()}`,
    `ADMIN_API_KEY=${tok()}é${tok()}`,
    `RUNPOD_API_KEY=${tok()}`,
    'ADMIN_WRITE_ROUTES_ENABLED=TRUE',
    `PAYSTAK_SECRET=${tok()}`
  ])
  assert.equal(r.status, 1, r.out)
  assert.match(r.out, /DATABASE_URL\s+set\s+not a valid URL/)
  assert.match(r.out, /REDIS_URL\s+set\s+host: remote/)
  assert.match(r.out, /JWT_SECRET\s+set\s+is the fake npm test\/smoke secret/)
  assert.match(r.out, /PAYSTACK_SECRET_KEY\s+set\s+not a Paystack secret key/)
  assert.match(r.out, /ADMIN_API_KEY\s+set\s+length ok \(32\+\), has non-ASCII/)
  assert.match(r.out, /ADMIN_WRITE_ROUTES_ENABLED\s+set\s+off/)
  assert.match(r.out, /never read by the code.*PAYSTAK_SECRET/)
  assertNoValueLeak(r.out, r.values)
})

test('short admin key and short JWT secret fail', () => {
  const r = runAudit([`ADMIN_API_KEY=${tok().slice(0, 10)}`, `JWT_SECRET=${tok().slice(0, 10)}`])
  assert.equal(r.status, 1)
  assert.match(r.out, /ADMIN_API_KEY\s+set\s+length too short/)
  assert.match(r.out, /JWT_SECRET\s+set\s+too short/)
  assertNoValueLeak(r.out, r.values)
})

test('missing required names exit 1; missing optional ones do not', () => {
  const r = runAudit(['LOG_LEVEL=debug'])
  assert.equal(r.status, 1)
  assert.match(r.out, /❌ TELEGRAM_BOT_TOKEN\s+missing/)
  assert.match(r.out, /SEED_ON_BOOT\s+missing/)
})

test('names come from the code: every name the code reads is classified', () => {
  const found = scanCodeNames()
  const unclassified = [...found].filter(n => !CLASSIFICATION[n])
  assert.deepEqual(unclassified, [], 'classify these in scripts/audit-env.js')
  const stale = Object.entries(CLASSIFICATION).filter(([n, c]) => c.level !== 'planned' && !found.has(n)).map(([n]) => n)
  assert.deepEqual(stale, [], 'the code no longer reads these: remove or mark planned')
  for (const n of ['ADMIN_WRITE_ROUTES_ENABLED', 'SEED_ON_BOOT', 'WHATSAPP_ENABLED', 'FX_PRIMARY_URL', 'FX_FALLBACK_URL', 'TELEGRAM_API_ROOT']) {
    assert.ok(found.has(n), `${n} should be found in the code`)
  }
  assert.equal(CLASSIFICATION.RUNPOD_DEFAULT_IMAGE.level, 'planned')
})

test('audit script cannot connect anywhere: it imports only fs, path, url and dotenv', () => {
  const src = readFileSync('scripts/audit-env.js', 'utf8')
  const imports = [...src.matchAll(/^import .* from ['"]([^'"]+)['"]/gm)].map(m => m[1]).sort()
  assert.deepEqual(imports, ['dotenv', 'node:fs', 'node:path', 'node:url'])
  assert.doesNotMatch(src, /\bimport\(|require\(|fetch\(/)
})
