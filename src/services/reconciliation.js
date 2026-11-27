import axios from 'axios'
import { prisma } from '../db/prisma.js'

const RUNPOD_API_KEY = process.env.RUNPOD_API_KEY
const RUNPOD_API_URL = process.env.RUNPOD_API_URL || 'https://rest.runpod.io/v1'

/**
 * Fetch actual cost from RunPod for a given time period
 */
export async function fetchRunPodBilling(startDate, endDate) {
  try {
    const response = await axios.get(`${RUNPOD_API_URL}/billing`, {
      params: {
        startDate: startDate.toISOString(),
        endDate: endDate.toISOString()
      },
      headers: { 'Authorization': `Bearer ${RUNPOD_API_KEY}` },
      timeout: 30000
    })
    return response.data
  } catch (err) {
    console.error('RunPod billing fetch failed:', err.message)
    return null
  }
}

/**
 * Reconcile billed vs. actual for a specific job
 */
export async function reconcileJob(jobId) {
  const job = await prisma.job.findUnique({ where: { id: jobId } })
  if (!job || !job.providerJobId) return null

  const billedNGN = job.totalCostNGN
  const actualUSD = job.providerCostUSD || 0
  const fxRate = job.fxRateAtProvision || 1600
  const actualNGN = actualUSD * fxRate

  const margin = billedNGN - actualNGN
  const marginPercent = billedNGN > 0 ? (margin / billedNGN) * 100 : 0

  return {
    jobId,
    gpuType: job.gpuType,
    hours: job.requestedHours,
    billedNGN,
    actualUSD,
    actualNGN,
    marginNGN: margin,
    marginPercent,
    status: job.status
  }
}

/**
 * Daily reconciliation – compare all jobs from yesterday
 */
export async function runDailyReconciliation() {
  const yesterday = new Date()
  yesterday.setDate(yesterday.getDate() - 1)
  yesterday.setHours(0, 0, 0, 0)

  const today = new Date(yesterday)
  today.setDate(today.getDate() + 1)

  const jobs = await prisma.job.findMany({
    where: {
      completedAt: { gte: yesterday, lt: today },
      providerJobId: { not: null },
      providerCostUSD: { not: null }
    }
  })

  let totalBilled = 0
  let totalActual = 0
  let issues = []

  for (const job of jobs) {
    const reconciled = await reconcileJob(job.id)
    if (!reconciled) continue

    totalBilled += reconciled.billedNGN
    totalActual += reconciled.actualNGN

    if (reconciled.marginPercent < 15) {
      issues.push({ jobId: job.id, marginPercent: reconciled.marginPercent })
    }
  }

  const report = {
    date: yesterday.toISOString().slice(0, 10),
    jobCount: jobs.length,
    totalBilledNGN: totalBilled,
    totalActualNGN: totalActual,
    grossMarginNGN: totalBilled - totalActual,
    grossMarginPercent: totalBilled > 0 ? ((totalBilled - totalActual) / totalBilled) * 100 : 0,
    issues
  }

  console.log(`📊 Reconciliation: ${jobs.length} jobs, margin ₦${(totalBilled - totalActual).toFixed(2)} (${report.grossMarginPercent.toFixed(1)}%)`)

  return report
}

export async function runNightlyReconciliation() {
  return await runDailyReconciliation()
}