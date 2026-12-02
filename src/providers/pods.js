// ============================================================
// Provider-neutral pod operations.
//
// The RunPod and Vast.ai modules return different shapes: getRunPodStatus returns an
// object ({ status: 'RUNNING' }) and terminateRunPod returns { success }, while the
// Vast.ai functions return a string and a boolean. Callers compared RunPod's object to
// the string 'RUNNING', which never matched, so RunPod pods were never terminated at
// the end of a job and the poller never saw them exit. Everything outside src/providers
// now goes through these functions and gets one shape back.
// ============================================================
import { getRunPodStatus, terminateRunPod, listRunPodPods } from './runpod.js'
import { getVastaiStatus, terminateVastai, listVastaiInstances } from './vastai.js'

/** The pod name every VoltCore job uses, so a pod can be found even if its id was never saved. */
export const podNameFor = jobId => `voltcore-${jobId}`

/** @returns {'running'|'starting'|'exited'|'unknown'} */
export async function getPodState(providerName, podId) {
  if (providerName === 'runpod') {
    const s = await getRunPodStatus(podId)
    const status = String(s?.status || '').toUpperCase()
    if (status === 'RUNNING') return 'running'
    if (['EXITED', 'TERMINATED'].includes(status)) return 'exited'
    if (['CREATED', 'RESTARTING'].includes(status)) return 'starting'
    return 'unknown'
  }
  if (providerName === 'vastai') {
    const s = String((await getVastaiStatus(podId)) || '').toLowerCase()
    if (s === 'running') return 'running'
    if (['exited', 'stopped', 'offline'].includes(s)) return 'exited'
    if (['loading', 'created', 'scheduling'].includes(s)) return 'starting'
    return 'unknown'
  }
  return 'unknown'
}

/** @returns {Promise<boolean>} true only when the pod is gone (terminated or already absent). */
export async function terminatePod(providerName, podId) {
  try {
    if (providerName === 'runpod') return (await terminateRunPod(podId))?.success === true
    if (providerName === 'vastai') return (await terminateVastai(podId)) === true
  } catch (err) {
    console.error(`Terminate ${providerName}/${podId} threw: ${err.message}`)
  }
  return false
}

/**
 * Find pods by name on every provider. Used by the sweep to catch a pod created just
 * before a crash, before its id was saved.
 * @returns {Promise<Array<{ providerName: string, podId: string }>>}
 */
export async function findPodsByName(name) {
  const found = []
  for (const [providerName, list] of [['runpod', listRunPodPods], ['vastai', listVastaiInstances]]) {
    try {
      for (const p of await list()) if (p.name === name) found.push({ providerName, podId: String(p.id) })
    } catch (err) {
      console.error(`Listing ${providerName} pods failed: ${err.message}`)
      throw err // a failed listing must not be read as "no orphan"
    }
  }
  return found
}

/**
 * What the provider actually charged for a pod, in USD.  THE ONE REAL PROVIDER CALL for
 * actual cost: everything else (validation, margin, storage) lives in
 * services/actualcost.js and is tested against fakes.
 *
 * NOT WIRED YET, on purpose. RunPod's and Vast.ai's billing response shapes have not been
 * confirmed against a real account (the live RunPod test comes first). Until they are,
 * this returns null ("not known") for every provider and makes no network call, so
 * nothing is built on an assumed response shape.
 *
 * Contract when wired: resolve to { costUSD: number, source: string } or null if the
 * provider does not report it (yet). Throw only for real transport errors.
 * @param {string} providerName  'runpod' | 'vastai'
 * @param {string} podId
 * @param {{ startedAt: Date|null, completedAt: Date|null }} window
 */
export async function getActualPodCostUSD(providerName, podId, window) { // eslint-disable-line no-unused-vars
  return null
}
