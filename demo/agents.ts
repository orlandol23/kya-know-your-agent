/**
 * npx tsx demo/agents.ts [--real] [--offline]
 *
 * The buyer side of the demo: two agents, one paid endpoint, same request.
 *
 *   established   0xeA258496…9F04   exchange-funded, long history        -> expects 200
 *   fresh         generated now, zero history by construction           -> expects 403
 *
 * The 403 arrives BEFORE settlement: the fresh agent signs a payment, the gate
 * refuses it, and no USDC moves. The reason is in the response body.
 *
 * How each agent pays. An agent WITH a private key is a real @x402/fetch client:
 * it gets the 402, signs the EIP-3009 authorization and retries with the
 * PAYMENT-SIGNATURE header. Signing is offline, so a wallet with zero funds can do it,
 * which is exactly what a fresh wallet is. An agent WITHOUT a key sends a
 * synthetic PAYMENT-SIGNATURE header: same wire format, real address, placeholder
 * signature. Only the simulated facilitator accepts that; it exists because
 * the established address is a third party's and its key is not ours.
 *
 * So by default: fresh = real @x402/fetch client, established = synthetic
 * header, endpoint in simulated-settlement mode. Either way the gate reads the
 * same header field and runs the same code.
 *
 * --real   both agents must be real clients and the endpoint must run --real.
 *          DEMO_ESTABLISHED_PRIVATE_KEY: a wallet with Base mainnet history
 *          (score above 84) holding USDC on Base Sepolia. Without it, only the
 *          fresh agent runs.
 *
 * --offline  pairs with `paid-endpoint.ts --offline`: the gate replays committed
 *            fixtures, so the fresh agent must be an address that HAS one. It
 *            becomes 0xeB94Dd…6B97 (generated on D2, key discarded, zero
 *            transactions by construction), sent as a synthetic header.
 *
 * Env: DEMO_URL (http://localhost:4021/chem), DEMO_ESTABLISHED_PRIVATE_KEY,
 * DEMO_FRESH_PRIVATE_KEY (generated when absent).
 */

import { randomBytes } from 'node:crypto'

import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http'
import type { PaymentRequired, PaymentRequirements } from '@x402/core/types'
import { ExactEvmScheme } from '@x402/evm/exact/client'
import { wrapFetchWithPayment, x402Client } from '@x402/fetch'
import type { Address, Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import { loadDotEnv } from '../src/config.js'
import { PAYMENT_HEADER, VERDICT_HEADER } from '../src/gate.js'
import {
  ESTABLISHED_ADDRESS,
  FRESH_FIXTURE_ADDRESS,
  NETWORK,
  PLACEHOLDER_SIGNATURE,
  type ExactPayload,
} from './facilitator.js'

loadDotEnv()

const REAL = process.argv.includes('--real')
const OFFLINE = process.argv.includes('--offline')

type Agent = {
  name: string
  address: Address
  /** Present -> real @x402/fetch client. Absent -> synthetic header. */
  key: Hex | undefined
  expect: 200 | 403
}

type Outcome = {
  status: number
  verdict: string | null
  reason: string | null
  settlement: string | null
  body: unknown
}

function endpointUrl(): string {
  const base = process.env.DEMO_URL?.trim() || `http://localhost:${process.env.DEMO_PORT?.trim() || 4021}/chem`
  const url = new URL(base)
  url.searchParams.set('q', 'synthesis route for compound X')
  return url.toString()
}

function keyFromEnv(name: string): Hex | undefined {
  const value = process.env[name]?.trim()
  return value ? (value as Hex) : undefined
}

function agents(): Agent[] {
  const establishedKey = keyFromEnv('DEMO_ESTABLISHED_PRIVATE_KEY')
  const freshKey = keyFromEnv('DEMO_FRESH_PRIVATE_KEY') ?? generatePrivateKey()

  const list: Agent[] = []
  if (establishedKey !== undefined) {
    list.push({ name: 'established', address: privateKeyToAccount(establishedKey).address, key: establishedKey, expect: 200 })
  } else if (!REAL) {
    list.push({ name: 'established', address: ESTABLISHED_ADDRESS, key: undefined, expect: 200 })
  } else {
    console.log('  established  skipped: --real needs DEMO_ESTABLISHED_PRIVATE_KEY (a wallet with history, holding Sepolia USDC)')
  }
  if (OFFLINE) {
    list.push({ name: 'fresh', address: FRESH_FIXTURE_ADDRESS, key: undefined, expect: 403 })
  } else {
    list.push({ name: 'fresh', address: privateKeyToAccount(freshKey).address, key: freshKey, expect: 403 })
  }
  return list
}

/** The price the endpoint quoted, from the 402 it answered. */
function quote(response: Response): { required: PaymentRequired; option: PaymentRequirements } {
  const header = response.headers.get('PAYMENT-REQUIRED')
  if (header === null) throw new Error('402 without a PAYMENT-REQUIRED header')
  const required = decodePaymentRequiredHeader(header)
  const option = required.accepts.find(({ scheme, network }) => scheme === 'exact' && network === NETWORK)
  if (option === undefined) throw new Error(`no exact-scheme payment offered on ${NETWORK}`)
  return { required, option }
}

function logQuote({ amount, network }: PaymentRequirements, nextStep: string): void {
  console.log(`    402  payment required: ${Number(amount) / 1e6} USDC on ${network}`)
  console.log(`         ${nextStep}`)
}

/** Log every hop, so the 402 -> pay -> retry sequence is visible on screen. */
const loggingFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init)
  const isPaying = request.headers.has(PAYMENT_HEADER)
  const response = await fetch(request)
  if (response.status === 402 && !isPaying) {
    logQuote(quote(response).option, `signing payment, retrying with ${PAYMENT_HEADER}...`)
  }
  return response
}

/**
 * The synthetic client: what @x402/fetch does, minus the signature. Same
 * header name, same base64 JSON, same `payload.authorization.from`.
 */
async function syntheticFetchWithPayment(url: string, from: Address): Promise<Response> {
  const first = await fetch(url)
  if (first.status !== 402) return first
  const { required, option } = quote(first)
  logQuote(option, `building synthetic ${PAYMENT_HEADER} (address only, no key), retrying...`)

  const now = Math.floor(Date.now() / 1000)
  const payload: ExactPayload = {
    signature: PLACEHOLDER_SIGNATURE,
    authorization: {
      from,
      to: option.payTo as Address,
      value: option.amount,
      validAfter: String(now - 600),
      validBefore: String(now + option.maxTimeoutSeconds),
      nonce: `0x${randomBytes(32).toString('hex')}`,
    },
  }
  const header = encodePaymentSignatureHeader({
    x402Version: 2,
    resource: required.resource,
    accepted: option,
    payload,
  })
  return fetch(url, { headers: { [PAYMENT_HEADER]: header } })
}

function payAs(key: Hex): typeof fetch {
  const client = new x402Client().register(NETWORK, new ExactEvmScheme(privateKeyToAccount(key)))
  return wrapFetchWithPayment(loggingFetch, client)
}

async function run(agent: Agent, url: string): Promise<Outcome> {
  const response =
    agent.key !== undefined ? await payAs(agent.key)(url) : await syntheticFetchWithPayment(url, agent.address)

  const text = await response.text()
  let body: unknown = text
  try {
    body = JSON.parse(text)
  } catch {
    // not JSON, keep the text
  }
  const record = body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {}

  const settleHeader = response.headers.get('PAYMENT-RESPONSE')
  let settlement: string | null = null
  if (settleHeader !== null) {
    const settled = decodePaymentResponseHeader(settleHeader)
    settlement = settled.extra?.simulated
      ? 'SIMULATED (no funds moved)'
      : settled.success
        ? `tx ${settled.transaction}`
        : 'settlement failed'
  }

  return {
    status: response.status,
    verdict: response.headers.get(VERDICT_HEADER),
    reason: typeof record.reason === 'string' ? record.reason : typeof record.error === 'string' ? record.error : null,
    settlement,
    body,
  }
}

function report(agent: Agent, outcome: Outcome): boolean {
  const indent = '    '
  const ok = outcome.status === agent.expect
  const record = outcome.body !== null && typeof outcome.body === 'object' ? (outcome.body as Record<string, unknown>) : {}

  if (outcome.status === 200) {
    console.log(`${indent}200  OK · served${outcome.verdict ? `   X-KYA-Verdict: ${outcome.verdict}` : ''}${outcome.settlement ? `   settlement: ${outcome.settlement}` : ''}`)
    if (typeof record.answer === 'string') console.log(`${indent}     ${record.answer}`)
  } else if (outcome.status === 403) {
    console.log(`${indent}403  REFUSED before settlement · paid nothing   X-KYA-Verdict: ${outcome.verdict ?? '?'}`)
    console.log(`${indent}     reason: ${outcome.reason ?? '(none given)'}`)
    if (record.gated === true) console.log(`${indent}     compliance gate: not scored, blocked`)
    if (typeof record.evidence === 'string') console.log(`${indent}     evidence: ${record.evidence}`)
  } else {
    console.log(`${indent}${outcome.status}  ${outcome.reason ?? JSON.stringify(outcome.body).slice(0, 200)}`)
  }
  console.log(`${indent}${ok ? '✔' : '✘'} expected ${agent.expect}`)
  console.log('')
  return ok
}

async function main(): Promise<void> {
  const url = endpointUrl()
  console.log('')
  console.log(`KYA demo · two agents, one paid endpoint   (${REAL ? 'REAL settlement' : 'simulated settlement'}${OFFLINE ? ', offline fixtures' : ''})`)
  console.log(`  endpoint  ${url}`)
  console.log('')

  const list = agents()
  let allOk = true
  for (const agent of list) {
    const how = agent.key !== undefined ? '@x402/fetch client' : 'synthetic header, no key'
    const origin = agent.name === 'fresh'
      ? OFFLINE ? 'fixture: generated on D2, zero history' : 'generated now, zero history'
      : 'calibration set, exchange-funded'
    console.log(`  ${agent.name.padEnd(12)} ${agent.address}   ${origin}   [${how}]`)
    try {
      const outcome = await run(agent, url)
      allOk = report(agent, outcome) && allOk
    } catch (error) {
      console.log(`    ✘ ${error instanceof Error ? error.message : String(error)}`)
      console.log('')
      allOk = false
    }
  }

  const ranBoth = list.length === 2
  console.log(
    !allOk
      ? '  outcome differs from expected, see above'
      : ranBoth
        ? '  fresh wallet blocked, established wallet served. Nothing was paid for the refusal.'
        : '  fresh wallet blocked, nothing paid. Set DEMO_ESTABLISHED_PRIVATE_KEY to run the established agent for real.',
  )
  process.exitCode = allOk ? 0 : 1
}

await main()
