/**
 * npm test   ->   tsx --test
 *
 * What a consumer relies on after the response is gone: the attestation says
 * when it stops being good and where its data came from, inside the signature,
 * and a consumer in another language rebuilds the same bytes.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

import { recoverMessageAddress } from 'viem'

import { canonicalize, signAttestation, attesterAccount } from '../src/attest.js'
import { ATTESTATION_TTL_MS, ConfigError } from '../src/config.js'
import { kyaGate } from '../src/gate.js'
import { verify } from '../src/verify.js'

const ATTESTER_KEY = `0x${'11'.repeat(32)}`
process.env.ATTESTER_PRIVATE_KEY = ATTESTER_KEY

const ESTABLISHED = '0xeA258496a9311Ffe29CDf920Ca0E8BB4B41c9F04'

/** The Python one-liner from the README, reading the body on stdin. */
const PYTHON_CANONICAL =
  "import json,sys; body=json.loads(sys.stdin.buffer.read()); sys.stdout.buffer.write(json.dumps(body, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode())"

test('an attestation expires ten minutes after it is issued', async () => {
  const { attestation } = await verify(ESTABLISHED, { offline: true })
  assert.equal(Date.parse(attestation.expires_at) - Date.parse(attestation.issued_at), ATTESTATION_TTL_MS)
})

test('changing the expiry or the source loses the signer', async () => {
  const { attestation, source } = await verify(ESTABLISHED, { offline: true })
  const { signature, ...body } = attestation
  assert.equal(body.source, source)
  assert.equal(body.source, 'fixture')

  const recover = (message: string): Promise<string> => recoverMessageAddress({ message, signature })
  assert.equal(await recover(JSON.stringify(body)), attestation.attester, 'control: the untouched body must verify')

  const postponed = { ...body, expires_at: '2099-01-01T00:00:00.000Z' }
  const relabelled = { ...body, source: 'live' }
  assert.notEqual(await recover(JSON.stringify(postponed)), attestation.attester)
  assert.notEqual(await recover(JSON.stringify(relabelled)), attestation.attester)
})

test('the README Python snippet rebuilds the signed bytes, accents included', async (t) => {
  if (spawnSync('python3', ['--version']).status !== 0) return t.skip('python3 is not installed')

  const { attestation } = await verify(ESTABLISHED, { offline: true })
  const { signature: _signature, ...original } = attestation
  const signed = await signAttestation({ ...original, reasons: ['financiado por José Ñandú'] }, attesterAccount())
  const { signature, ...body } = signed

  const python = spawnSync('python3', ['-I', '-c', PYTHON_CANONICAL], { input: JSON.stringify(body) })
  const message = python.stdout.toString('utf8')
  assert.equal(message, canonicalize(body), python.stderr.toString())
  assert.equal(await recoverMessageAddress({ message, signature }), attestation.attester)
})

test('the gate refuses to mount without an attester key', () => {
  delete process.env.ATTESTER_PRIVATE_KEY
  process.env.KYA_OFFLINE = '1'
  try {
    assert.throws(() => kyaGate(), ConfigError)
  } finally {
    process.env.ATTESTER_PRIVATE_KEY = ATTESTER_KEY
    delete process.env.KYA_OFFLINE
  }
})
