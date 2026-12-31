/**
 * npx tsx demo/paid-endpoint.ts [--real] [--offline]
 *
 * The seller side of the demo: a paid inference endpoint behind the KYA gate.
 * The story is a hosted chemistry model, priced per call over x402, whose
 * operator cares who is calling because the output can be misused.
 *
 *   GET /chem?q=...      $0.001 USDC on Base Sepolia
 *
 * The gate runs between verifying the payment and settling it:
 *
 *   app.use(paymentMiddleware(...))            x402-express: is this payment signed
 *   app.get('/chem', kyaGate(), handler)       who signed it, 403 if suspicious
 *
 * x402-express settles only after a response below 400, so a 403 from the gate
 * means the rejected agent pays nothing. Reputation is read from Base MAINNET
 * (the agent's real history); the payment runs on Base SEPOLIA with the same
 * address.
 *
 * Two modes, same gate, same x402-express middleware, same routes:
 *
 *   default   settlement SIMULATED. x402-express is pointed at a stub
 *             facilitator served by this same process: /verify checks the
 *             signature, /settle moves nothing. No testnet funds needed.
 *             The X-PAYMENT-RESPONSE header carries `simulated: true`.
 *   --real    settlement REAL through https://x402.org/facilitator on Base
 *             Sepolia. The paying wallet needs Sepolia USDC and DEMO_PAY_TO
 *             should be an address you control.
 *
 * --offline makes the gate replay data/fixtures/ instead of reading Blockscout
 * (see src/history.ts): the demo survives Blockscout being down. A payer with
 * no fixture is refused with 503, still before settlement.
 *
 * Env: DEMO_PORT (4021), DEMO_PAY_TO (defaults to the attester address, which
 * is fine for simulated mode and wrong for real mode).
 */

import { fileURLToPath } from 'node:url'

import express, { type Request, type Response } from 'express'
import type { Address } from 'viem'
import { paymentMiddleware, type Network } from 'x402-express'

import { attesterAccount } from '../src/attest.js'
import { chainId } from '../src/blockscout.js'
import { ConfigError, loadDotEnv } from '../src/config.js'
import { kyaGate, type GateOptions, type GateResult } from '../src/gate.js'
import { isOffline, listFixtures, setOffline } from '../src/history.js'
import { requireVerifyConfig } from '../src/verify.js'
import { stubFacilitator } from './facilitator.js'

const DEFAULT_PORT = 4021
const NETWORK: Network = 'base-sepolia'
const PRICE = '$0.001'
const REAL_FACILITATOR = 'https://x402.org/facilitator'

function port(): number {
  const value = Number(process.env.DEMO_PORT)
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_PORT
}

function payTo(): Address {
  const value = process.env.DEMO_PAY_TO?.trim()
  return value ? (value as Address) : attesterAccount().address
}

function answer(): string {
  // A stand-in for the model. The point of the demo is who gets to ask, so the
  // placeholder deliberately says nothing about what was asked.
  return '[chem-model] query answered -> this is a demo answer; the real model would reply here.'
}

export type PaidEndpointOptions = {
  payTo: Address
  facilitatorUrl: `${string}://${string}`
  gate?: GateOptions
}

/** The seller's app, without listening, so a test drives the same wiring the demo runs. */
export function buildPaidEndpoint(options: PaidEndpointOptions): express.Express {
  const app = express()
  app.disable('x-powered-by')

  // 1. x402: 402 with requirements when there is no payment, 402 again when the
  //    signature is not the payer's. Settles only after a response below 400.
  app.use(
    paymentMiddleware(
      options.payTo,
      {
        'GET /chem': {
          price: PRICE,
          network: NETWORK,
          config: {
            description: 'Chemistry model inference (demo)',
            mimeType: 'application/json',
          },
        },
      },
      { url: options.facilitatorUrl },
    ),
  )

  // 2. Who signed that payment, and what have they done. Scoped to the paid
  //    route: a bare app.use() would also run on routes x402 does not guard,
  //    where the header is still unverified. A 403 here is never settled.
  app.get('/chem', kyaGate(options.gate), (_req: Request, res: Response) => {
    const kya = res.locals.kya as GateResult | undefined
    res.json({
      answer: answer(),
      served_to: kya?.payer ?? null,
      kya_verdict: kya?.verification.verdict.verdict ?? null,
      kya_score: kya?.verification.verdict.score ?? null,
    })
  })

  return app
}

function main(): void {
  loadDotEnv()
  if (process.argv.includes('--offline')) setOffline(true)
  const isReal = process.argv.includes('--real')

  try {
    requireVerifyConfig()
  } catch (error) {
    console.error(error instanceof ConfigError ? error.message : String(error))
    process.exitCode = 1
    return
  }

  const listenPort = port()
  const receiver = payTo()
  const app = express()
  if (!isReal) app.use('/facilitator', stubFacilitator())
  app.use(
    buildPaidEndpoint({
      payTo: receiver,
      facilitatorUrl: isReal ? REAL_FACILITATOR : `http://localhost:${listenPort}/facilitator`,
    }),
  )

  app.listen(listenPort, () => {
    console.log(`KYA demo · paid endpoint  GET http://localhost:${listenPort}/chem?q=...`)
    console.log(`  price        ${PRICE} USDC on ${NETWORK}   pay to ${receiver}`)
    console.log(`  settlement   ${isReal ? `REAL via ${REAL_FACILITATOR}` : 'SIMULATED (stub facilitator, no funds move; run with --real for x402.org)'}`)
    console.log(`  reputation   Base mainnet, chain ${chainId()}, via KYA gate before settlement` + (isOffline() ? `   OFFLINE: replaying ${listFixtures().length} fixture(s), no network` : ''))
    console.log('')
    console.log('  waiting for agents...')
    console.log('')
  })
}

// Only listen when run directly, not when a test imports buildPaidEndpoint().
const isEntryPoint = process.argv[1] === fileURLToPath(import.meta.url)
if (isEntryPoint) main()
