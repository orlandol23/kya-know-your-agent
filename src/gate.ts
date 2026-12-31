/**
 * kyaGate: Express middleware that decides who may pay, BEFORE anything is paid.
 *
 *   app.use(paymentMiddleware(payTo, routes))        // 1. x402: is this payment signed
 *   app.get('/resource', kyaGate(), handler)         // 2. who signed it, 3. serve
 *
 * It sits between verifying the payment and settling it. Two questions decide
 * that position, and they are not the same question:
 *
 *   Who can be CHARGED? x402-express settles only after a response below 400,
 *   so a 403 from here means the refused agent paid nothing.
 *
 *   Who can make the seller SPEND? One verdict costs six metered Blockscout
 *   calls. Mounted ahead of the payment middleware, this reads a payer address
 *   nobody signed for, and a forged header spends the day's quota for free. So
 *   it runs behind it, and only on the paid route: an app.use() would also run
 *   on routes x402 does not guard. test/gate-order.test.ts counts the calls.
 *
 * What it reads: the x402 v1 `X-PAYMENT` header, base64 JSON, payer address at
 * `payload.authorization.from`. It does not check the signature over it. The
 * payment middleware already has, which is why the mount order is not optional.
 *
 * Decision, from src/verify.ts, the same pipeline as GET /verify:
 *
 *   suspicious (incl. gated)  -> 403, reason and signed attestation in the body
 *   unknown                   -> next(), header X-KYA-Verdict: unknown
 *   trusted                   -> next(), header X-KYA-Verdict: trusted
 *
 * Only `suspicious` blocks. `unknown` is "some history, not enough to vouch
 * for": passing it is the default because blocking it is the seller's policy,
 * not KYA's, and the header lets a handler apply that policy.
 *
 * A payment whose payer cannot be read is refused with 403. By the time it gets
 * here it verified, so letting it through would serve an agent nobody checked.
 * Requests without a payment header pass through: on a paid route x402 already
 * answered them with 402, and on a free route there is nobody to check.
 *
 * If reputation cannot be read (Blockscout down), the gate fails CLOSED with
 * 503: an agent that cannot be checked is not served, and still pays nothing.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { getAddress, isAddress, type Address } from 'viem'

import { BlockscoutError } from './blockscout.js'
import { verify, type Verification } from './verify.js'

export const PAYMENT_HEADER = 'X-PAYMENT'
export const VERDICT_HEADER = 'X-KYA-Verdict'

export type GateOptions = {
  /** address -> verification. Defaults to verify() from src/verify.ts. */
  verify?: (address: Address) => Promise<Verification>
  /** One line per decision. Defaults to console.log; pass () => {} to silence. */
  log?: (line: string) => void
}

/**
 * The payer address inside an x402 v1 X-PAYMENT header, checksummed, or null
 * when the header is not base64 JSON with an EVM address at
 * payload.authorization.from. Pure; never throws.
 */
export function payerFromPaymentHeader(header: string): Address | null {
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8'))
  } catch {
    return null
  }
  if (decoded === null || typeof decoded !== 'object') return null
  const payload = (decoded as { payload?: unknown }).payload
  if (payload === null || typeof payload !== 'object') return null
  const authorization = (payload as { authorization?: unknown }).authorization
  if (authorization === null || typeof authorization !== 'object') return null
  const from = (authorization as { from?: unknown }).from
  if (typeof from !== 'string' || !isAddress(from, { strict: false })) return null
  return getAddress(from)
}

/** What the gate stores in res.locals.kya for the handler behind it. */
export type GateResult = {
  payer: Address
  verification: Verification
}

function short(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}

export function kyaGate(options: GateOptions = {}): RequestHandler {
  const check = options.verify ?? verify
  const log = options.log ?? console.log

  async function gate(req: Request, res: Response, next: NextFunction): Promise<void> {
    const header = req.header(PAYMENT_HEADER)
    if (header === undefined) {
      next()
      return
    }

    const payer = payerFromPaymentHeader(header)
    if (payer === null) {
      log('[kya] unreadable payer  403')
      res.status(403).json({ error: 'KYA gate: payer cannot be identified, payment refused before settlement' })
      return
    }

    let verification: Verification
    try {
      verification = await check(payer)
    } catch (error) {
      const upstream = error instanceof BlockscoutError
      const detail = error instanceof Error ? error.message : String(error)
      log(`[kya] ${short(payer)}  ${upstream ? '503' : '500'}  cannot verify: ${detail}`)
      res.status(upstream ? 503 : 500).json({
        error: upstream
          ? 'KYA gate: reputation source unavailable, payment refused before settlement'
          : 'KYA gate: internal error, payment refused before settlement',
        payer,
        ...(upstream ? { detail } : {}),
      })
      return
    }

    const { verdict, attestation } = verification
    res.setHeader(VERDICT_HEADER, verdict.verdict)
    res.locals.kya = { payer, verification } satisfies GateResult

    if (verdict.verdict === 'suspicious') {
      log(
        `[kya] ${short(payer)}  403  ${verdict.gated ? 'GATED' : 'SUSPICIOUS'} score ${verdict.score}` +
          `  ${verdict.summary}`,
      )
      res.status(403).json({
        error: 'KYA gate: payer refused before settlement',
        verdict: verdict.verdict,
        gated: verdict.gated,
        score: verdict.score,
        reason: verdict.summary,
        reasons: verdict.reasons,
        payer,
        evidence: attestation.evidence.blockscout_url,
        attestation,
      })
      return
    }

    log(`[kya] ${short(payer)}  pass  ${verdict.verdict.toUpperCase()} score ${verdict.score}`)
    next()
  }

  return (req, res, next) => {
    void gate(req, res, next)
  }
}
