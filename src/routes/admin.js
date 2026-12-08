import express from 'express'
import { prisma } from '../db/prisma.js'
import { authenticateAdmin, adminWritesGate, adminServerError } from '../middleware/adminauth.js'

const router = express.Router()
// Every route needs the admin key; write actions also need ADMIN_WRITE_ROUTES_ENABLED=true.
router.use(authenticateAdmin, adminWritesGate)

// ============================================================
// AUTH MIDDLEWARE
// ============================================================
// Shared, hardened admin check (header only, timing-safe, rate-limited): middleware/adminauth.js

// ============================================================
// GET /api/admin/stats
// ============================================================
router.get('/stats', authenticateAdmin, async (req, res) => {
  try {
    const [totalUsers, totalJobs, jobsByStatus, totalRevenue, totalWalletBalance, last24hJobs] = await Promise.all([
      prisma.user.count(),
      prisma.job.count(),
      prisma.job.groupBy({ by: ['status'], _count: true }),
      prisma.job.aggregate({ where: { status: 'completed' }, _sum: { totalCostNGN: true } }),
      prisma.creditWallet.aggregate({ _sum: { balance: true } }),
      prisma.job.count({ where: { createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } } })
    ])

    res.json({
      totalUsers,
      totalJobs,
      jobsByStatus: jobsByStatus.reduce((acc, item) => {
        acc[item.status] = item._count
        return acc
      }, {}),
      totalRevenueNGN: totalRevenue._sum.totalCostNGN || 0,
      totalWalletBalanceNGN: totalWalletBalance._sum.balance || 0,
      last24hJobs
    })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/stats', err)
  }
})

// ============================================================
// GET /api/admin/jobs
// ============================================================
router.get('/jobs', authenticateAdmin, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1
    const limit = parseInt(req.query.limit) || 20
    const status = req.query.status
    const skip = (page - 1) * limit
    const where = status ? { status } : {}

    const [jobs, total] = await Promise.all([
      prisma.job.findMany({
        where, skip, take: limit,
        orderBy: { createdAt: 'desc' },
        include: { user: { select: { firstName: true, telegramId: true } } }
      }),
      prisma.job.count({ where })
    ])

    res.json({
      jobs,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) }
    })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/jobs', err)
  }
})

// ============================================================
// GET /api/admin/users
// ============================================================
router.get('/users', authenticateAdmin, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1
    const limit = parseInt(req.query.limit) || 20
    const skip = (page - 1) * limit

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        skip, take: limit,
        orderBy: { createdAt: 'desc' },
        include: { wallet: true, _count: { select: { jobs: true } } }
      }),
      prisma.user.count()
    ])

    res.json({
      users,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) }
    })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/users', err)
  }
})

// ============================================================
// POST /api/admin/users/:userId/credit
// ============================================================
router.post('/users/:userId/credit', authenticateAdmin, async (req, res) => {
  try {
    const { userId } = req.params
    const { amount, reason, reference } = req.body
    if (!amount || amount <= 0) return res.status(400).json({ error: 'Invalid amount' })

    // Through the ledger: audit row with the reason. Send the same `reference` again to
    // retry safely; a repeat is refused instead of crediting twice.
    const { randomUUID } = await import('node:crypto')
    const { applyWalletChange, DuplicateReferenceError } = await import('../services/walletLedger.js')
    try {
      await applyWalletChange(userId, 'admin_credit', Number(amount), {
        reference: reference ? `admin_${reference}` : `admin_${randomUUID()}`,
        description: `Admin credit: ${reason || 'no reason given'}`
      })
    } catch (err) {
      if (err instanceof DuplicateReferenceError) return res.status(409).json({ error: 'This credit was already applied' })
      throw err
    }
    const wallet = await prisma.creditWallet.findUnique({ where: { userId } })

    console.log(`💰 Admin credited ₦${amount} to ${userId}: ${reason || 'no reason'}`)
    res.json({ success: true, wallet, reason })
  } catch (err) {
    adminServerError(res, 'POST /api/admin/users/:userId/credit', err)
  }
})

// ============================================================
// POST /api/admin/jobs/:jobId/refund
// ============================================================
router.post('/jobs/:jobId/refund', authenticateAdmin, async (req, res) => {
  try {
    // Once-only refund of the hold: stops the pod first, never refunds twice, and never
    // refunds more than was held (₦0 for jobs created before holds existed).
    const { refundJob } = await import('../services/billing.js')
    const result = await refundJob(req.params.jobId, 'admin')
    if (!result.ok) return res.status(result.pending ? 202 : 400).json({ error: result.error, pending: !!result.pending })
    res.json({ success: true, refunded: result.refunded, legacy: !!result.legacy })
  } catch (err) {
    adminServerError(res, 'POST /api/admin/jobs/:jobId/refund', err)
  }
})

// ============================================================
// POST /api/admin/jobs/:jobId/cancel
// ============================================================
router.post('/jobs/:jobId/cancel', authenticateAdmin, async (req, res) => {
  try {
    const { jobId } = req.params
    const { handleJobCancellation } = await import('../services/failHandler.js')
    const result = await handleJobCancellation(jobId)

    if (!result.success) return res.status(400).json({ error: result.error })
    res.json({ success: true, refunded: result.refunded })
  } catch (err) {
    adminServerError(res, 'POST /api/admin/jobs/:jobId/cancel', err)
  }
})

// ============================================================
// GET /api/admin/revenue
// ============================================================
router.get('/revenue', authenticateAdmin, async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 7
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000)

    const jobs = await prisma.job.findMany({
      where: { createdAt: { gte: since }, status: 'completed' },
      select: { gpuType: true, providerName: true, totalCostNGN: true, requestedHours: true }
    })

    const byProvider = {}
    const byGpu = {}
    let totalRevenue = 0
    let totalHours = 0

    for (const job of jobs) {
      const provider = job.providerName || 'unknown'
      const gpu = job.gpuType

      byProvider[provider] = byProvider[provider] || { count: 0, revenue: 0, hours: 0 }
      byProvider[provider].count++
      byProvider[provider].revenue += job.totalCostNGN
      byProvider[provider].hours += job.requestedHours

      byGpu[gpu] = byGpu[gpu] || { count: 0, revenue: 0, hours: 0 }
      byGpu[gpu].count++
      byGpu[gpu].revenue += job.totalCostNGN
      byGpu[gpu].hours += job.requestedHours

      totalRevenue += job.totalCostNGN
      totalHours += job.requestedHours
    }

    res.json({
      period: `Last ${days} days`,
      totalRevenue,
      totalJobs: jobs.length,
      totalHours,
      averageRevenuePerJob: jobs.length > 0 ? totalRevenue / jobs.length : 0,
      byProvider,
      byGpu
    })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/revenue', err)
  }
})

// ============================================================
// GET /api/admin/fx
// ============================================================
router.get('/fx', authenticateAdmin, async (req, res) => {
  try {
    const { getFxRate, getBufferedFxRate } = await import('../services/fx.js')
    const { getAllPricesNGN } = await import('../services/pricing.js')
    const rate = await getFxRate()
    const bufferedRate = await getBufferedFxRate()
    const prices = await getAllPricesNGN()
    res.json({ rawRate: rate, bufferedRate, buffer: '20%', pricesNGN: prices, timestamp: new Date().toISOString() })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/fx', err)
  }
})

// ============================================================
// GET /api/admin/health
// ============================================================
// The same database and Redis checks as /ready (time-limited, cached 2s), reported per check.
// (This used to import services/healthCheck.js, which never existed: every call was a 500.)
router.get('/health', authenticateAdmin, async (req, res) => {
  try {
    const { getReadiness } = await import('../services/readiness.js')
    const r = await getReadiness()
    res.json({ database: r.checks.database, redis: r.checks.redis, timestamp: new Date().toISOString() })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/health', err)
  }
})

// ============================================================
// POST /api/admin/reconcile
// ============================================================
router.post('/reconcile', authenticateAdmin, async (req, res) => {
  try {
    const { runNightlyReconciliation } = await import('../services/reconciliation.js')
    const report = await runNightlyReconciliation()
    res.json({ success: true, report })
  } catch (err) {
    adminServerError(res, 'POST /api/admin/reconcile', err)
  }
})

// ============================================================
// GET /api/admin/queue  (Day 11)
// ============================================================
router.get('/queue', authenticateAdmin, async (req, res) => {
  try {
    const { gpuQueue } = await import('../index.js').catch(() => ({}))
    if (!gpuQueue) return res.status(500).json({ error: 'Queue not available' })

    const counts = await gpuQueue.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed', 'paused')
    res.json(counts)
  } catch (err) {
    adminServerError(res, 'GET /api/admin/queue', err)
  }
})

// ============================================================
// GET /api/admin/users/:userId/active-jobs  (Day 11)
// ============================================================
router.get('/users/:userId/active-jobs', authenticateAdmin, async (req, res) => {
  try {
    const { userId } = req.params
    const jobs = await prisma.job.findMany({
      where: { userId, status: { in: ['pending', 'provisioning', 'running'] } },
      orderBy: { createdAt: 'desc' }
    })
    res.json({ jobs, count: jobs.length })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/users/:userId/active-jobs', err)
  }
})

// ============================================================
// POST /api/admin/users/:userId/set-limit  (Day 11)
// ============================================================
router.post('/users/:userId/set-limit', authenticateAdmin, async (req, res) => {
  try {
    const { userId } = req.params
    const { limit } = req.body
    if (!limit || limit < 1 || limit > 20) return res.status(400).json({ error: 'Limit must be between 1 and 20' })

    const user = await prisma.user.update({
      where: { id: userId },
      data: { maxConcurrentJobs: limit }
    })
    res.json({ success: true, maxConcurrentJobs: user.maxConcurrentJobs })
  } catch (err) {
    adminServerError(res, 'POST /api/admin/users/:userId/set-limit', err)
  }
})

// ============================================================
// POST /api/admin/users/:userId/cancel-all  (Day 11)
// ============================================================
router.post('/users/:userId/cancel-all', authenticateAdmin, async (req, res) => {
  try {
    const { userId } = req.params
    const { handleJobCancellation } = await import('../services/failHandler.js')

    const activeJobs = await prisma.job.findMany({
      where: { userId, status: { in: ['pending', 'provisioning', 'running'] } }
    })

    const results = []
    for (const job of activeJobs) {
      const result = await handleJobCancellation(job.id)
      results.push({ jobId: job.id, ...result })
    }

    res.json({
      success: true,
      cancelled: results.filter(r => r.success).length,
      failed: results.filter(r => !r.success).length,
      results
    })
  } catch (err) {
    adminServerError(res, 'POST /api/admin/users/:userId/cancel-all', err)
  }
})

// ============================================================
// DLQ ROUTES  (Day 10)
// ============================================================
router.get('/dlq', authenticateAdmin, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1
    const limit = parseInt(req.query.limit) || 20
    const skip = (page - 1) * limit
    const reviewed = req.query.reviewed === 'true' ? true : req.query.reviewed === 'false' ? false : undefined
    const where = reviewed !== undefined ? { reviewed } : {}

    const [jobs, total] = await Promise.all([
      prisma.deadLetterJob.findMany({ where, skip, take: limit, orderBy: { createdAt: 'desc' } }),
      prisma.deadLetterJob.count({ where })
    ])

    res.json({ jobs, pagination: { page, limit, total, pages: Math.ceil(total / limit) } })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/dlq', err)
  }
})

// ============================================================
// GET /api/admin/models
// ============================================================
router.get('/models', authenticateAdmin, async (req, res) => {
  try {
    const models = await prisma.model.findMany({
      include: {
        _count: { select: { fineTuneJobs: true } }
      }
    })
    res.json({ models })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/models', err)
  }
})

// ============================================================
// GET /api/admin/fine-tune-jobs
// ============================================================
router.get('/fine-tune-jobs', authenticateAdmin, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1
    const limit = parseInt(req.query.limit) || 20
    const skip = (page - 1) * limit

    const [jobs, total] = await Promise.all([
      prisma.fineTuneJob.findMany({
        skip, take: limit,
        orderBy: { createdAt: 'desc' },
        include: { model: true }
      }),
      prisma.fineTuneJob.count()
    ])

    res.json({ jobs, pagination: { page, limit, total, pages: Math.ceil(total / limit) } })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/fine-tune-jobs', err)
  }
})

// ============================================================
// GET /api/admin/smes
// ============================================================
router.get('/smes', authenticateAdmin, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1
    const limit = parseInt(req.query.limit) || 20
    const skip = (page - 1) * limit

    const [smes, total] = await Promise.all([
      prisma.sme.findMany({
        skip, take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          user: { select: { firstName: true, telegramId: true } },
          _count: { select: { datasets: true, customModels: true } }
        }
      }),
      prisma.sme.count()
    ])

    res.json({ smes, pagination: { page, limit, total, pages: Math.ceil(total / limit) } })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/smes', err)
  }
})

// ============================================================
// GET /api/admin/smes/:id
// ============================================================
router.get('/smes/:id', authenticateAdmin, async (req, res) => {
  try {
    const sme = await prisma.sme.findUnique({
      where: { id: req.params.id },
      include: {
        user: true,
        datasets: true,
        customModels: { include: { fineTuneJob: true } }
      }
    })
    if (!sme) return res.status(404).json({ error: 'SME not found' })
    res.json({ sme })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/smes/:id', err)
  }
})

// ============================================================
// GET /api/admin/sme-usage
// ============================================================
router.get('/sme-usage', authenticateAdmin, async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 30
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000)

    const usage = await prisma.smeUsage.groupBy({
      by: ['smeId'],
      where: { createdAt: { gte: since } },
      _sum: { tokens: true, costNGN: true },
      _count: true
    })

    // Enrich with SME names
    const smeIds = usage.map(u => u.smeId)
    const smes = await prisma.sme.findMany({
      where: { id: { in: smeIds } },
      select: { id: true, name: true }
    })

    const smeMap = Object.fromEntries(smes.map(s => [s.id, s.name]))

    const enriched = usage.map(u => ({
      smeId: u.smeId,
      smeName: smeMap[u.smeId] || 'unknown',
      requests: u._count,
      tokens: u._sum.tokens || 0,
      costNGN: u._sum.costNGN || 0
    }))

    res.json({
      period: `Last ${days} days`,
      totalSmes: enriched.length,
      totalTokens: enriched.reduce((s, u) => s + u.tokens, 0),
      totalCostNGN: enriched.reduce((s, u) => s + u.costNGN, 0),
      bySme: enriched.sort((a, b) => b.costNGN - a.costNGN)
    })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/sme-usage', err)
  }
})

// ============================================================
// GET /api/admin/smes/:id/usage
// ============================================================
router.get('/smes/:id/usage', authenticateAdmin, async (req, res) => {
  try {
    const { id } = req.params
    const days = parseInt(req.query.days) || 30
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000)

    const [sme, usage, recentLogs] = await Promise.all([
      prisma.sme.findUnique({ where: { id } }),
      prisma.smeUsage.aggregate({
        where: { smeId: id, createdAt: { gte: since } },
        _sum: { tokens: true, costNGN: true },
        _count: true
      }),
      prisma.smeUsage.findMany({
        where: { smeId: id },
        orderBy: { createdAt: 'desc' },
        take: 20
      })
    ])

    if (!sme) return res.status(404).json({ error: 'SME not found' })

    res.json({
      sme,
      period: `Last ${days} days`,
      requests: usage._count,
      tokens: usage._sum.tokens || 0,
      costNGN: usage._sum.costNGN || 0,
      recentLogs
    })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/smes/:id/usage', err)
  }
})

// ============================================================
// GET /api/admin/api-usage
// ============================================================
router.get('/api-usage', authenticateAdmin, async (req, res) => {
  try {
    const days = parseInt(req.query.days) || 7
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000)

    const usage = await prisma.apiUsage.aggregate({
      where: { createdAt: { gte: since } },
      _sum: { tokens: true, costNGN: true },
      _count: true
    })

    res.json({
      period: `Last ${days} days`,
      totalRequests: usage._count,
      totalTokens: usage._sum.tokens || 0,
      totalCostNGN: usage._sum.costNGN || 0
    })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/api-usage', err)
  }
})

router.post('/dlq/:id/review', authenticateAdmin, async (req, res) => {
  try {
    const { id } = req.params
    const dlqJob = await prisma.deadLetterJob.update({
      where: { id },
      data: { reviewed: true, reviewedAt: new Date() }
    })
    res.json({ success: true, dlqJob })
  } catch (err) {
    adminServerError(res, 'POST /api/admin/dlq/:id/review', err)
  }
})

router.post('/dlq/:id/retry', authenticateAdmin, async (req, res) => {
  try {
    const { id } = req.params
    const dlqJob = await prisma.deadLetterJob.findUnique({ where: { id } })
    if (!dlqJob) return res.status(404).json({ error: 'DLQ job not found' })

    const originalJob = await prisma.job.update({
      where: { id: dlqJob.originalJobId },
      data: { status: 'pending', retryCount: 0, isDeadLetter: false, lastError: null, failedAt: null }
    })

    const { gpuQueue } = await import('../index.js').catch(() => ({}))
    if (gpuQueue) {
      await gpuQueue.add('provision-gpu', {
        jobId: originalJob.id,
        gpuType: originalJob.gpuType,
        hours: originalJob.requestedHours,
        userId: originalJob.userId,
        userTelegramId: originalJob.userId,
        jobType: originalJob.jobType
      })
    }

    await prisma.deadLetterJob.update({
      where: { id },
      data: { reviewed: true, reviewedAt: new Date() }
    })

    res.json({ success: true, retried: originalJob.id })
  } catch (err) {
    adminServerError(res, 'POST /api/admin/dlq/:id/retry', err)
  }
})


// ============================================================
// GET /api/admin/errors – Recent errors
// ============================================================
router.get('/errors', authenticateAdmin, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1
    const limit = parseInt(req.query.limit) || 50
    const skip = (page - 1) * limit
    const level = req.query.level
    const where = level ? { level } : {}

    const [errors, total] = await Promise.all([
      prisma.errorLog.findMany({
        where, skip, take: limit,
        orderBy: { createdAt: 'desc' }
      }),
      prisma.errorLog.count({ where })
    ])

    res.json({
      errors,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) }
    })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/errors', err)
  }
})

// ============================================================
// DELETE /api/admin/errors – Clear old errors
// ============================================================
router.delete('/errors', authenticateAdmin, async (req, res) => {
  try {
    const olderThanDays = parseInt(req.query.days) || 7
    const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000)

    const result = await prisma.errorLog.deleteMany({
      where: { createdAt: { lt: cutoff } }
    })

    res.json({ success: true, deleted: result.count })
  } catch (err) {
    adminServerError(res, 'DELETE /api/admin/errors', err)
  }
})

// ============================================================
// GET /api/admin/metrics – Prometheus text (for dashboards)
// ============================================================
router.get('/metrics', authenticateAdmin, async (req, res) => {
  try {
    const { getMetrics } = await import('../services/metrics.js')
    const metrics = await getMetrics()
    res.type('text/plain').send(metrics)
  } catch (err) {
    adminServerError(res, 'GET /api/admin/metrics', err)
  }
})

// ============================================================
// GET /api/admin/growth – Growth dashboard
// ============================================================
router.get('/growth', authenticateAdmin, async (req, res) => {
  try {
    const { calculateKFactor, getGrowthTrends } = await import('../services/growth.js')
    const [kFactor, trends] = await Promise.all([
      calculateKFactor(),
      getGrowthTrends(30)
    ])

    res.json({ kFactor, trends })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/growth', err)
  }
})
 
// ============================================================
// GET /api/admin/ledger
// ============================================================
router.get('/ledger', authenticateAdmin, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1
    const limit = parseInt(req.query.limit) || 50
    const skip = (page - 1) * limit
    const type = req.query.type

    const where = type ? { type } : {}

    const [entries, total] = await Promise.all([
      prisma.walletLedger.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: { }
      }),
      prisma.walletLedger.count({ where })
    ])

    res.json({
      entries,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) }
    })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/ledger', err)
  }
})

// ============================================================
// GET /api/admin/ledger/stats
// ============================================================
router.get('/ledger/stats', authenticateAdmin, async (req, res) => {
  try {
    const stats = await prisma.walletLedger.groupBy({
      by: ['type'],
      _sum: { amountNGN: true },
      _count: true
    })

    const totalTopups = await prisma.walletLedger.aggregate({
      where: { type: 'topup' },
      _sum: { amountNGN: true }
    })

    const totalDebits = await prisma.walletLedger.aggregate({
      where: { type: 'job_debit' },
      _sum: { amountNGN: true }
    })

    res.json({
      byType: stats,
      totalTopupsNGN: totalTopups._sum.amountNGN || 0,
      totalDebitsNGN: Math.abs(totalDebits._sum.amountNGN || 0)
    })
  } catch (err) {
    adminServerError(res, 'GET /api/admin/ledger/stats', err)
  }
})







// ============================================================
// GET /api/admin/ambassadors
// ============================================================
router.get('/ambassadors', authenticateAdmin, async (req, res) => {
  try {
    const { listAmbassadors } = await import('../services/ambassadors.js')
    const page = parseInt(req.query.page) || 1
    const limit = parseInt(req.query.limit) || 20
    const data = await listAmbassadors(page, limit)
    res.json(data)
  } catch (err) {
    adminServerError(res, 'GET /api/admin/ambassadors', err)
  }
})

export default router