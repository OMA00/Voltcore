import { prisma } from '../db/prisma.js'
import { listRunPodGpus } from '../providers/runpod.js'

/**
 * Sync RunPod GPU availability + pricing into ProviderCapability table
 */
export async function syncRunPodCapabilities() {
  console.log('🔄 Syncing RunPod capabilities...')

  const gpuTypes = ['3090', '4090', 'a100', 'h100']
  let synced = 0

  for (const gpuType of gpuTypes) {
    try {
      const gpus = await listRunPodGpus(gpuType)

      for (const gpu of gpus) {
        await prisma.providerCapability.upsert({
          where: {
            provider_gpuType_gpuCount_interconnect: {
              provider: 'runpod',
              gpuType,
              gpuCount: 1,
              interconnect: 'none'
            }
          },
          create: {
            provider: 'runpod',
            gpuType,
            gpuCount: 1,
            interconnect: 'none',
            nodeAffinity: 'single',
            pricePerHourUSD: gpu.pricePerHr || 0,
            region: gpu.dataCenterId || 'us',
            availability: gpu.stockStatus === 'Available' ? 'available' : 'unavailable'
          },
          update: {
            pricePerHourUSD: gpu.pricePerHr || 0,
            availability: gpu.stockStatus === 'Available' ? 'available' : 'unavailable',
            updatedAt: new Date()
          }
        })
        synced++
      }
    } catch (err) {
      console.error(`Failed to sync ${gpuType}:`, err.message)
    }
  }

  console.log(`✅ Synced ${synced} RunPod GPU capabilities`)
}

/**
 * Start hourly sync
 */
export function startProviderSync() {
  console.log('🔄 Provider sync started (hourly)')
  syncRunPodCapabilities().catch(err => console.error('Initial sync failed:', err))
  setInterval(() => {
    syncRunPodCapabilities().catch(err => console.error('Sync failed:', err))
  }, 60 * 60 * 1000)
}