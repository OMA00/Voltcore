// Refuse to run tests or smoke on a Node major version other than production's.
//
// Production builds on the Dockerfile's image (node:20-alpine); .nvmrc and package.json
// "engines" say the same. A different local Node gives results that do not describe
// production: under Node 24, Telegraf's node-fetch fails with "Premature close" and the
// suite goes red although the code is fine.
//
// Fix: `nvm use` (reads .nvmrc). Override, knowingly: ALLOW_ANY_NODE=1.
import { readFileSync } from 'node:fs'
import path from 'node:path'

export function requireProductionNode(root) {
  const wanted = readFileSync(path.join(root, '.nvmrc'), 'utf8').trim().replace(/^v/, '').split('.')[0]
  const have = process.versions.node.split('.')[0]
  if (have === wanted) return
  const msg = `Node ${process.versions.node} is running, but production uses Node ${wanted} (.nvmrc, Dockerfile).`
  if (process.env.ALLOW_ANY_NODE === '1') {
    console.warn(`⚠️ ${msg} Continuing because ALLOW_ANY_NODE=1: results may not match production.`)
    return
  }
  console.error(`Refusing to run: ${msg}\nRun \`nvm use\` first (or set ALLOW_ANY_NODE=1 to override knowingly).`)
  process.exit(2)
}
