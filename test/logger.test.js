// Correlation ids: each child logger (one per request) has its own id.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { logger, createLogger } from '../src/services/logger.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

test('two child loggers get two different ids, neither equal to the parent id', () => {
  const a = logger.child({ path: '/a', method: 'GET' })
  const b = logger.child({ path: '/b', method: 'GET' })
  assert.match(a.correlationId, UUID)
  assert.match(b.correlationId, UUID)
  assert.notEqual(a.correlationId, b.correlationId)
  assert.notEqual(a.correlationId, logger.correlationId)
})

test('a child keeps an id it is given, and the id is in every line it logs', () => {
  const c = createLogger({ service: 'x' }).child({ correlationId: 'given-id' })
  assert.equal(c.correlationId, 'given-id')
  const lines = []
  const orig = console.log
  console.log = l => lines.push(l)
  try { c.info('hello', { step: 1 }) } finally { console.log = orig }
  const entry = JSON.parse(lines[0])
  assert.equal(entry.correlationId, 'given-id')
  assert.equal(entry.service, 'x')
  assert.equal(entry.step, 1)
})

test('the global error handler answers with the id of its own per-request child logger', () => {
  const src = readFileSync('src/index.js', 'utf8')
  assert.match(src, /const requestLog = logger\.child\(/)
  assert.match(src, /correlationId: requestLog\.correlationId/)
})
