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

import type { FacilitatorClient } from '@x402/core/server'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { wrapFetchWithPayment, x402Client } from '@x402/fetch'
import type { Address, Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import { NETWORK, stubFacilitator } from '../demo/facilitator.js'
import { buildPaidEndpoint } from '../demo/paid-endpoint.js'
import { PAYMENT_HEADER, VERDICT_HEADER, type GateOptions } from '../src/gate.js'
import { verify } from '../src/verify.js'

const ESTABLISHED = '0xeA258496a9311Ffe29CDf920Ca0E8BB4B41c9F04'
const PAY_TO: Address = `0x${'22'.repeat(20)}`
const CALLS_PER_VERIFY = 6

const servers: Server[] = []
let cacheDir = ''
let blockscoutCalls = 0
let settlements = 0

const facilitator: FacilitatorClient = stubFacilitator({ log: () => {}, onSettle: () => (settlements += 1) })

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
  const app = buildPaidEndpoint({ payTo: PAY_TO, facilitator, gate: { log: () => {}, ...gate } })
  return listen(createServer(app))
}

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64')
const randomHex = (bytes: number): Hex => `0x${randomBytes(bytes).toString('hex')}`

/** What the endpoint asks for, exactly as its 402 quotes it, so a forgery fails on the signature alone. */
async function quotedRequirements(url: string): Promise<unknown> {
  const header = (await fetch(url)).headers.get('PAYMENT-REQUIRED')
  assert.ok(header, 'the endpoint must quote a price')
  return (JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as { accepts: unknown[] }).accepts[0]
}

/** Everything a real payment has except a signature by `from`. Random payer, so no cache can answer. */
function forgedPayment(accepted: unknown): string {
  const now = Math.floor(Date.now() / 1000)
  return encode({
    x402Version: 2,
    accepted,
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
async function payAndFetch(url: string, transport: typeof fetch = fetch): Promise<{ payer: Address; response: Response }> {
  const account = privateKeyToAccount(generatePrivateKey())
  const client = new x402Client().register(NETWORK, new ExactEvmScheme(account))
  return { payer: account.address, response: await wrapFetchWithPayment(transport, client)(url) }
}

test('a payment nobody signed reaches Blockscout zero times', async () => {
  const base = await startEndpoint()
  const accepted = await quotedRequirements(`${base}/chem`)
  const attempts = [
    { name: 'well-formed, forged signature', path: '/chem', header: forgedPayment(accepted), status: 402 },
    { name: 'only a payer address', path: '/chem', header: encode({ payload: { authorization: { from: randomHex(20) } } }), status: 402 },
    { name: 'a route nobody charges for', path: '/not-a-route', header: forgedPayment(accepted), status: 404 },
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

test('the gate judges the payer who signed, not one named in a v1 header', async () => {
  const decoy = encode({ payload: { authorization: { from: ESTABLISHED } } })
  const addDecoy: typeof fetch = (input, init) => {
    const request = new Request(input, init)
    if (request.headers.has(PAYMENT_HEADER)) request.headers.set('X-PAYMENT', decoy)
    return fetch(request)
  }
  const { payer, response } = await payAndFetch(`${await startEndpoint()}/chem`, addDecoy)

  assert.equal(response.status, 403)
  assert.equal(((await response.json()) as { payer: string }).payer, payer)
})
