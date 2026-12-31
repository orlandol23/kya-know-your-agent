/**
 * npx tsx scripts/build-static.ts [outDir]     default: dist/
 *
 * The demo UI with no server behind it: ui/index.html plus one recorded answer
 * per committed fixture. Any static host can serve the result, so the demo costs
 * nothing to keep up and has no key to leak or quota to spend.
 *
 * The answers are not written by hand. The real server runs offline for a
 * moment and its responses to GET /verify are saved as they come, so the page
 * cannot show something the code would not say.
 *
 * With no ATTESTER_PRIVATE_KEY the signing key is generated here, used once and
 * never written anywhere: nobody, this project included, can sign as it again.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { generatePrivateKey } from 'viem/accounts'

import { listFixtures } from '../src/history.js'
import { createApp } from '../src/server.js'

const UI_FILE = fileURLToPath(new URL('../ui/index.html', import.meta.url))
const DEFAULT_OUT_DIR = 'dist'

/** Tells ui/index.html to read recorded/ instead of calling /verify. */
const markAsRecorded = (html: string): string => html.replace('<html lang="en">', '<html lang="en" data-recorded>')

export async function buildStatic(outDir: string): Promise<string[]> {
  process.env.ATTESTER_PRIVATE_KEY ??= generatePrivateKey()
  const recordedDir = join(outDir, 'recorded')
  rmSync(recordedDir, { recursive: true, force: true })
  mkdirSync(recordedDir, { recursive: true })
  writeFileSync(join(outDir, 'index.html'), markAsRecorded(readFileSync(UI_FILE, 'utf8')))

  const server = createServer(createApp())
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const addresses = listFixtures()
  try {
    for (const address of addresses) {
      const response = await fetch(`${base}/verify?address=${address}&explain=1&offline=1`)
      if (!response.ok) throw new Error(`${address}: the server answered ${response.status}`)
      writeFileSync(join(recordedDir, `${address.toLowerCase()}.json`), await response.text())
    }
  } finally {
    server.closeAllConnections()
    server.close()
  }
  return addresses
}

const isEntryPoint = process.argv[1] === fileURLToPath(import.meta.url)
if (isEntryPoint) {
  const outDir = process.argv[2] ?? DEFAULT_OUT_DIR
  const addresses = await buildStatic(outDir)
  console.log(`KYA · static demo in ${outDir}/, ${addresses.length} recorded answers`)
  console.log(`  python3 -m http.server -d ${outDir} 8080     then open http://localhost:8080`)
}
