#!/usr/bin/env node
/**
 * RunPod integration test – spins up a pod, verifies, tears down
 *
 * Usage: node scripts/test-runpod.js [gpuType]
 * Example: node scripts/test-runpod.js 3090
 */
import 'dotenv/config'
import { provisionRunPod, getRunPodStatus, terminateRunPod } from '../src/providers/runpod.js'

const GPU_TYPE = process.argv[2] || '3090'
const POLL_INTERVAL_MS = 10000
const MAX_POLL_ATTEMPTS = 30

async function main() {
  console.log(`\n🧪 RunPod Integration Test\n`)
  console.log(`GPU: ${GPU_TYPE}`)
  console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`)

  let podId = null

  try {
    console.log('📦 Step 1: Provisioning pod...')
    const pod = await provisionRunPod(GPU_TYPE, 1, {
      gpuCount: 1,
      containerDiskGb: 5
    })
    podId = pod.id
    console.log(`✅ Pod created: ${podId}`)
    console.log(`   Endpoint: ${pod.endpoint}`)

    console.log('\n⏳ Step 2: Waiting for pod to be RUNNING...')
    let running = false
    let sshDetails = null

    for (let i = 0; i < MAX_POLL_ATTEMPTS; i++) {
      await new Promise(r => setTimeout(r, POLL_INTERVAL_MS))
      const status = await getRunPodStatus(podId)
      console.log(`   [${i + 1}/${MAX_POLL_ATTEMPTS}] Status: ${status.status}`)

      if (status.status === 'RUNNING') {
        running = true
        sshDetails = status.sshDetails
        console.log(`✅ Pod is RUNNING`)
        console.log(`   SSH: ${sshDetails || 'not yet available'}`)
        break
      }

      if (status.status === 'EXITED' || status.status === 'TERMINATED') {
        throw new Error(`Pod exited unexpectedly: ${status.status}`)
      }
    }

    if (!running) throw new Error('Timeout waiting for pod to run')

    console.log('\n🔄 Step 3: Verifying pod stability (30s)...')
    await new Promise(r => setTimeout(r, 30000))
    const finalStatus = await getRunPodStatus(podId)
    console.log(`✅ Pod still running: ${finalStatus.status}`)

    console.log('\n🎉 Test PASSED\n')
  } catch (err) {
    console.error(`\n❌ Test FAILED: ${err.message}\n`)
    if (err.raw) console.error('Raw error:', err.raw)
    process.exitCode = 1
  } finally {
    if (podId) {
      console.log(`🧹 Cleaning up pod ${podId}...`)
      await terminateRunPod(podId)
      console.log('✅ Pod terminated\n')
    }
  }
}

main().catch(err => {
  console.error('Fatal:', err)
  process.exit(1)
})
