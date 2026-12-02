// ============================================================
// Actual provider cost at completion.
//
// At provisioning, Job.providerCostUSD holds an ESTIMATE (hourly price × requested hours)
// and Job.marginNGN is empty. When the job completes, this asks the provider what it
// really charged (pods.getActualPodCostUSD, the one real provider call) and, if it gets a
// believable answer, replaces the estimate with the actual cost and fills marginNGN.
//
// So, with no schema change:
//   marginNGN empty     -> providerCostUSD is an ESTIMATE (reports must label it so)
//   marginNGN filled    -> providerCostUSD is the ACTUAL provider charge
//
// Rules:
//   - No money moves here. The customer paid when the job was created.
//   - Written once per job: updateMany guarded by status 'completed' AND marginNGN null.
//   - marginNGN = billedNGN - actualUSD × fxRateAtProvision (the rate actually used).
//   - Margin check: the same cost at the 20%-buffered rate must still leave at least 25%
//     margin, otherwise admins are alerted. The buffer is for this check only; prices
//     are never changed here.
//   - If the provider gives no answer, or an implausible one, nothing is written and the
//     estimate stays (labelled as an estimate). Raw provider errors are logged, never shown.
// ============================================================
import { prisma } from '../db/prisma.js'
import { getActualPodCostUSD } from '../providers/pods.js'
import { sendToAdmins } from './messenger.js'
import { bufferedRate } from './fx.js'

export const MIN_MARGIN = 0.25
// A believable actual cost is between 0 and this many times the estimate. Anything else is
// treated as a bad answer (wrong units, wrong pod), logged, and not stored.
export const MAX_COST_VS_ESTIMATE = 10

const defaultDeps = {
  getActualCostUSD: (job) => getActualPodCostUSD(job.providerName, job.providerJobId,
    { startedAt: job.startedAt, completedAt: job.completedAt }),
  alertAdmins: sendToAdmins,
  log: (m) => console.log(m)
}

/** Pure: the margin numbers for an actual USD cost. */
export function marginFor({ billedNGN, fxRate, costUSD }) {
  const costNGN = costUSD * fxRate
  const marginNGN = billedNGN - costNGN
  const bufferedCostNGN = costUSD * bufferedRate(fxRate)
  const bufferedMargin = billedNGN > 0 ? (billedNGN - bufferedCostNGN) / billedNGN : -Infinity
  return {
    costNGN: round2(costNGN),
    marginNGN: round2(marginNGN),
    bufferedMarginPct: bufferedMargin,
    belowMinimum: !(bufferedMargin >= MIN_MARGIN)
  }
}

const round2 = n => Math.round(n * 100) / 100

/**
 * Record the actual provider cost for a completed job. Safe to call more than once.
 * @returns {{ recorded: boolean, reason?: string, marginNGN?: number, belowMinimum?: boolean }}
 */
export async function recordActualCost(jobId, deps = {}) {
  const d = { ...defaultDeps, ...deps }
  const job = await prisma.job.findUnique({ where: { id: jobId } })
  if (!job) return { recorded: false, reason: 'job not found' }
  if (job.status !== 'completed') return { recorded: false, reason: `job is ${job.status}` }
  if (job.marginNGN !== null) return { recorded: false, reason: 'already recorded' }
  if (!job.providerJobId || !job.providerName) return { recorded: false, reason: 'no pod' }
  if (!(job.fxRateAtProvision > 0)) return { recorded: false, reason: 'no fx rate recorded (legacy job)' }
  if (!(job.billedNGN > 0)) return { recorded: false, reason: 'no billed amount recorded' }

  let answer
  try {
    answer = await d.getActualCostUSD(job)
  } catch (err) {
    d.log(`⚠️ Actual cost for job ${jobId}: provider lookup failed: ${err?.message || err}`)
    return { recorded: false, reason: 'provider lookup failed' }
  }
  if (answer == null) {
    d.log(`Actual cost for job ${jobId}: not reported by ${job.providerName}; the estimate stays (labelled as estimate)`)
    return { recorded: false, reason: 'not reported by provider' }
  }

  const costUSD = Number(answer.costUSD)
  const estimateUSD = Number(job.providerCostUSD)
  const plausible = Number.isFinite(costUSD) && costUSD >= 0 &&
    (!(estimateUSD > 0) || costUSD <= estimateUSD * MAX_COST_VS_ESTIMATE)
  if (!plausible) {
    d.log(`⚠️ Actual cost for job ${jobId}: implausible answer from ${job.providerName} (${String(answer.costUSD).slice(0, 40)} USD vs estimate ${estimateUSD} USD); not stored`)
    return { recorded: false, reason: 'implausible provider answer' }
  }

  const m = marginFor({ billedNGN: job.billedNGN, fxRate: job.fxRateAtProvision, costUSD })
  const { count } = await prisma.job.updateMany({
    where: { id: jobId, status: 'completed', marginNGN: null },
    data: { providerCostUSD: costUSD, marginNGN: m.marginNGN }
  })
  if (count !== 1) return { recorded: false, reason: 'already recorded' }

  d.log(`💵 Job ${jobId}: actual cost $${costUSD} (${answer.source || job.providerName}), billed ₦${job.billedNGN}, margin ₦${m.marginNGN}`)
  if (m.belowMinimum) {
    const pct = Number.isFinite(m.bufferedMarginPct) ? `${Math.round(m.bufferedMarginPct * 100)}%` : 'n/a'
    try {
      await d.alertAdmins(
        `⚠️ Margin below ${MIN_MARGIN * 100}% on job ${jobId} (${job.gpuType}, ${job.providerName}).\n` +
        `Billed ₦${job.billedNGN}; actual cost $${costUSD} at ₦${job.fxRateAtProvision}/$ = ₦${m.costNGN}.\n` +
        `Margin at the 20%-buffered rate: ${pct}. No price was changed.`)
    } catch (err) {
      d.log(`Margin alert for job ${jobId} could not be sent: ${err?.message || err}`)
    }
  }
  return { recorded: true, marginNGN: m.marginNGN, belowMinimum: m.belowMinimum }
}
