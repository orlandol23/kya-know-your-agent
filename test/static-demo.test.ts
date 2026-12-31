/**
 * npm test   ->   tsx --test
 *
 * The static demo is what a visitor sees with no server running, so it has to
 * be the real answers, still verifiable, and carry no key.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { buildStatic } from '../scripts/build-static.js'
import { recoverAttester, type Attestation } from '../src/attest.js'

test('the static demo ships one verifiable recorded answer per fixture and no key', async () => {
  Reflect.deleteProperty(process.env, 'ATTESTER_PRIVATE_KEY')
  const outDir = mkdtempSync(join(tmpdir(), 'kya-static-'))
  try {
    const addresses = await buildStatic(outDir)
    const recorded = readdirSync(join(outDir, 'recorded'))
    assert.deepEqual(recorded.sort(), addresses.map((address) => `${address.toLowerCase()}.json`).sort())
    assert.equal(recorded.length, 4)

    const page = readFileSync(join(outDir, 'index.html'), 'utf8')
    assert.match(page, /<html lang="en" data-recorded>/)

    const key = process.env.ATTESTER_PRIVATE_KEY
    assert.ok(key, 'the build must have generated a key')
    for (const file of recorded) {
      const text = readFileSync(join(outDir, 'recorded', file), 'utf8')
      const { attestation } = JSON.parse(text) as { attestation: Attestation }
      assert.equal(attestation.source, 'fixture')
      assert.equal(await recoverAttester(attestation), attestation.attester)
      assert.ok(!text.includes(key.slice(2)), `${file} contains the signing key`)
    }
    assert.ok(!page.includes(key.slice(2)), 'the page contains the signing key')
  } finally {
    rmSync(outDir, { recursive: true, force: true })
  }
})
