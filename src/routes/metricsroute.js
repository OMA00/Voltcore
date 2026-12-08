// GET /metrics (Prometheus text). Admin only: it exposes revenue, user counts and error
// counts. Same check as /api/admin: x-api-key header, timing-safe compare, attempt limit.
// /health and /ready stay public (index.js).
import express from 'express'
import { authenticateAdmin } from '../middleware/adminauth.js'
import { getMetrics, getMetricsContentType } from '../services/metrics.js'

const router = express.Router()

router.get('/metrics', authenticateAdmin, async (req, res) => {
  try {
    const body = await getMetrics()
    res.set('Content-Type', getMetricsContentType())
    res.send(body)
  } catch (err) {
    console.error(`⚠️ GET /metrics failed: ${err?.message || err}`)
    res.status(500).send('Server error')
  }
})

export default router
