// Security headers: present on API and static responses, X-XSS-Protection 0, no CSP.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import express from 'express'
import { securityHeaders, SECURITY_HEADERS } from '../src/middleware/securityheader.js'

const servers = []
after(() => servers.forEach(s => s.close()))

async function serve() {
  // Same order as index.js: disable x-powered-by, headers, then static files and routes.
  const app = express()
  app.disable('x-powered-by')
  app.use(securityHeaders)
  app.use(express.static(path.resolve('src/public')))
  app.get('/health', (req, res) => res.send('OK'))
  app.get('/admin', (req, res) => res.sendFile(path.resolve('src/public/admin.html')))
  const s = await new Promise(r => { const srv = app.listen(0, '127.0.0.1', () => r(srv)) })
  servers.push(s)
  return `http://127.0.0.1:${s.address().port}`
}

for (const route of ['/health', '/admin', '/login.html']) {
  test(`${route}: every security header is set, X-XSS-Protection is 0, no CSP, no X-Powered-By`, async () => {
    const res = await fetch((await serve()) + route)
    assert.equal(res.status, 200)
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) assert.equal(res.headers.get(name), value, name)
    assert.equal(res.headers.get('x-xss-protection'), '0')
    assert.equal(res.headers.get('content-security-policy'), null)
    assert.equal(res.headers.get('x-powered-by'), null)
  })
}

test('/admin still serves the admin page (its inline script is not blocked by a CSP)', async () => {
  const res = await fetch((await serve()) + '/admin')
  const html = await res.text()
  assert.match(html, /<script>/)
  assert.equal(res.headers.get('content-security-policy'), null)
})

test('index.js: x-powered-by disabled and headers set before static files and API routes', () => {
  const src = readFileSync('src/index.js', 'utf8')
  const off = src.indexOf("app.disable('x-powered-by')")
  const headers = src.indexOf('app.use(securityHeaders)')
  const statics = src.indexOf('app.use(express.static(')
  const firstApi = src.indexOf("app.use('/api/")
  assert.ok(off > 0, 'x-powered-by disabled')
  assert.ok(headers > 0 && headers < statics, 'headers before static files')
  assert.ok(headers < firstApi, 'headers before API routes')
})
