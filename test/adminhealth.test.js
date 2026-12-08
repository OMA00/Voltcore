// GET /api/admin/health: the /ready database and Redis checks, behind the admin key.
import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { prisma } from './helpers.js'

const KEY = 'test-admin-health-key'
let server, url

before(async () => {
  process.env.ADMIN_API_KEY = KEY
  const { default: adminRouter } = await import('../src/routes/admin.js')
  const app = express()
  app.use('/api/admin', adminRouter)
  await new Promise(r => { server = app.listen(0, '127.0.0.1', r) })
  url = `http://127.0.0.1:${server.address().port}/api/admin/health`
})
after(async () => {
  server?.close()
  const { closeReadiness } = await import('../src/services/readiness.js')
  await closeReadiness() // the real Redis PING opens a client; without this the test process never exits
  await prisma.$disconnect()
})

test('no key: 401', async () => {
  assert.equal((await fetch(url)).status, 401)
})

test('right key: 200 with the fields the admin page reads (healthy, latency per check)', async () => {
  const res = await fetch(url, { headers: { 'x-api-key': KEY } })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.deepEqual(Object.keys(body).sort(), ['database', 'redis', 'timestamp'])
  for (const name of ['database', 'redis']) {
    assert.deepEqual(Object.keys(body[name]).sort(), ['healthy', 'latency'])
    assert.equal(body[name].healthy, true, `${name} reachable in the test setup`)
    assert.ok(Number.isFinite(body[name].latency))
  }
  assert.ok(!Number.isNaN(Date.parse(body.timestamp)))
})
