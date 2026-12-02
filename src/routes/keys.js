import express from 'express'
import { prisma } from '../db/prisma.js'
import { authenticateAdmin, adminWritesGate, adminServerError } from '../middleware/adminauth.js'
import { generateApiKey, listApiKeys, revokeApiKey, getUsageStats } from '../services/apiKeys.js'

const router = express.Router()
// Every route needs the admin key; issuing/revoking keys also needs ADMIN_WRITE_ROUTES_ENABLED=true.
router.use(authenticateAdmin, adminWritesGate)

/**
 * Simple auth – for now, use admin key or session (extend with proper auth later)
 */
// Shared, hardened admin check (header only, timing-safe, rate-limited): middleware/adminauth.js

// ============================================================
// POST /api/keys
// ============================================================
router.post('/', authenticateAdmin, async (req, res) => {
  try {
    const { userId, name } = req.body
    if (!userId) return res.status(400).json({ error: 'Missing userId' })

    const apiKey = await generateApiKey(userId, name || 'default')
    res.json({ success: true, apiKey })
  } catch (err) {
    adminServerError(res, 'POST /api/keys', err)
  }
})

// ============================================================
// GET /api/keys?userId=...
// ============================================================
router.get('/', authenticateAdmin, async (req, res) => {
  try {
    const { userId } = req.query
    if (!userId) return res.status(400).json({ error: 'Missing userId' })

    const keys = await listApiKeys(userId)
    const stats = await Promise.all(keys.map(k => getUsageStats(k.id)))

    res.json({
      keys: keys.map((k, i) => ({
        ...k,
        usage: stats[i]
      }))
    })
  } catch (err) {
    adminServerError(res, 'GET /api/keys', err)
  }
})

// ============================================================
// DELETE /api/keys/:id
// ============================================================
router.delete('/:id', authenticateAdmin, async (req, res) => {
  try {
    const { id } = req.params
    const { userId } = req.query
    if (!userId) return res.status(400).json({ error: 'Missing userId' })

    await revokeApiKey(id, userId)
    res.json({ success: true })
  } catch (err) {
    adminServerError(res, 'DELETE /api/keys/:id', err)
  }
})

export default router