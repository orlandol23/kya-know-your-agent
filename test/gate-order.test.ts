/**
 * npm test   ->   tsx --test
 *
 * The gate reads a metered API, so WHO may make it spend matters as much as
 * who may be charged. These run the demo's own wiring, buildPaidEndpoint(),
 * with the real x402 middleware and a real signed payment, against a local
 * server that stands in for Blockscout and counts every call it receives.
 *
 * Live mode on purpose: offline never calls Blockscout, so a counter stuck at
 * zero there would prove nothing.
 */

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'

import express from 'express'
import type { Address, Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { createSigner, wrapFetchWithPayment } from 'x402-fetch'

import { stubFacilitator } from '../demo/facilitator.js'
import { buildPaidEndpoint } from '../demo/paid-endpoint.js'
import { PAYMENT_HEADER, VERDICT_HEADER, type GateOptions } from '../src/gate.js'
import { verify } from '../src/verify.js'

const ESTABLISHED = '0xeA258496a9311Ffe29CDf920Ca0E8BB4B41c9F04'
const PAY_TO: Address = `0x${'22'.repeat(20)}`
const CALLS_PER_VERIFY = 6

const servers: Server[] = []
let cacheDir = ''
let facilitatorUrl: `${string}://${string}`
let blockscoutCalls = 0
let settlements = 0

function listen(server: Server): Promise<string> {
  servers.push(server)
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))
  })
}

before(async () => {
  const blockscout = createServer((_req, res) => {
    blockscoutCalls += 1
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ status: '1', message: 'OK', result: [], transactions_count: '0' }))
  })
  const facilitator = express().use(stubFacilitator({ log: () => {}, onSettle: () => (settlements += 1) }))
  facilitatorUrl = (await listen(createServer(facilitator))) as `${string}://${string}`

  cacheDir = mkdtempSync(join(tmpdir(), 'kya-cache-'))
  delete process.env.KYA_OFFLINE
  process.env.KYA_CACHE_DIR = cacheDir
  process.env.BLOCKSCOUT_API_URL = await listen(blockscout)
  process.env.BLOCKSCOUT_API_KEY = 'counted-not-real'
  process.env.ATTESTER_PRIVATE_KEY = `0x${'11'.repeat(32)}`
})

beforeEach(() => {
  blockscoutCalls = 0
  settlements = 0
})

after(async () => {
  await Promise.all(
    servers.map((server) => {
      server.closeAllConnections()
      return new Promise((resolve) => server.close(resolve))
    }),
  )
  rmSync(cacheDir, { recursive: true, force: true })
})

function startEndpoint(gate: GateOptions = {}): Promise<string> {
  const app = buildPaidEndpoint({ payTo: PAY_TO, facilitatorUrl, gate: { log: () => {}, ...gate } })
  return listen(createServer(app))
}

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64')
const randomHex = (bytes: number): Hex => `0x${randomBytes(bytes).toString('hex')}`

/** Everything a real payment has except a signature by `from`. Random payer, so no cache can answer. */
function forgedPayment(): string {
  const now = Math.floor(Date.now() / 1000)
  return encode({
    x402Version: 1,
    scheme: 'exact',
    network: 'base-sepolia',
    payload: {
      signature: randomHex(65),
      authorization: {
        from: randomHex(20),
        to: PAY_TO,
        value: '1000',
        validAfter: String(now - 600),
        validBefore: String(now + 60),
        nonce: randomHex(32),
      },
    },
  })
}

/** A real x402 client: gets the 402, signs the EIP-3009 authorization, retries. */
async function payAndFetch(url: string, key: Hex = generatePrivateKey()): Promise<{ payer: Address; response: Response }> {
  const signer = await createSigner('base-sepolia', key)
  return { payer: privateKeyToAccount(key).address, response: await wrapFetchWithPayment(fetch, signer)(url) }
}

test('a payment nobody signed reaches Blockscout zero times', async () => {
  const base = await startEndpoint()
  const attempts = [
    { name: 'well-formed, forged signature', path: '/chem', header: forgedPayment(), status: 402 },
    { name: 'only a payer address', path: '/chem', header: encode({ payload: { authorization: { from: randomHex(20) } } }), status: 402 },
    { name: 'a route nobody charges for', path: '/not-a-route', header: forgedPayment(), status: 404 },
  ]

  for (const { name, path, header, status } of attempts) {
    const response = await fetch(`${base}${path}`, { headers: { [PAYMENT_HEADER]: header } })
    await response.arrayBuffer()
    assert.equal(blockscoutCalls, 0, `${name}: the gate spent credit on a payment nobody signed`)
    assert.equal(response.status, status, name)
  }
})

test('a signed payment from a wallet with no history is read, refused and never settled', async () => {
  const { payer, response } = await payAndFetch(`${await startEndpoint()}/chem`)
  const body = (await response.json()) as { payer: string; score: number; attestation: { address: string } }

  assert.equal(response.status, 403)
  assert.equal(response.headers.get(VERDICT_HEADER), 'suspicious')
  assert.equal(body.payer, payer)
  assert.equal(body.attestation.address, payer)
  assert.equal(blockscoutCalls, CALLS_PER_VERIFY, 'control: a real payer must reach Blockscout')
  assert.equal(settlements, 0, 'a refused payer was charged')
})

test('a signed payment from a trusted payer is served and settled once', async () => {
  const trusted = await verify(ESTABLISHED, { offline: true })
  const { response } = await payAndFetch(`${await startEndpoint({ verify: async () => trusted })}/chem`)

  assert.equal(response.status, 200)
  assert.equal(response.headers.get(VERDICT_HEADER), 'trusted')
  assert.equal(((await response.json()) as { kya_score: number }).kya_score, 857)
  assert.equal(settlements, 1)
})
