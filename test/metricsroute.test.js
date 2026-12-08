// GET /metrics is admin-only; failures return a generic "Server error", never err.message.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import express from 'express'

const KEY = 'test-metrics-key'
let server, url

before(async () => {
  process.env.ADMIN_API_KEY = KEY
  const { default: metricsRouter } = await import('../src/routes/metricsroute.js')
  const app = express()
  app.get('/health', (req, res) => res.sendStatus(200)) // stands in for the public route
  app.use(metricsRouter)
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r) })
  url = `http://127.0.0.1:${server.address().port}`
})
after(() => server?.close())

test('no key: 401, and no metrics in the body', async () => {
  const res = await fetch(`${url}/metrics`)
  assert.equal(res.status, 401)
  assert.doesNotMatch(await res.text(), /voltcore_|# HELP/)
})

test('key in the URL is refused too', async () => {
  assert.equal((await fetch(`${url}/metrics?api_key=${KEY}`)).status, 401)
})

test('right key: 200 with Prometheus text', async () => {
  const res = await fetch(`${url}/metrics`, { headers: { 'x-api-key': KEY } })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /text\/plain/)
  assert.match(await res.text(), /# HELP/)
})

test('other routes are not affected by the metrics router', async () => {
  assert.equal((await fetch(`${url}/health`)).status, 200)
})

test('the route never sends err.message; the generic text is "Server error"', () => {
  const src = readFileSync('src/routes/metricsroute.js', 'utf8')
  assert.doesNotMatch(src, /send\([^)]*err\.message/)
  assert.match(src, /status\(500\)\.send\('Server error'\)/)
})
