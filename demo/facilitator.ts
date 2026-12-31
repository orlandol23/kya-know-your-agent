/**
 * The stub facilitator: the two calls x402-express makes, answered locally so
 * the demo needs no testnet funds. /settle moves nothing. /verify is NOT a
 * rubber stamp: it recovers the EIP-3009 signature, because a stub that
 * approves everything would hide the one thing the mount order is there to
 * show, that an unsigned payment never reaches the gate.
 *
 * The exception is explicit. Two demo addresses have no key available: the
 * established one belongs to a third party and the offline fresh one had its
 * key discarded. Those two, and only with the all-zero placeholder signature,
 * are accepted. Nothing outside this process accepts them.
 */

import express, { type Request, type Response, type Router } from 'express'
import { isAddressEqual, verifyTypedData, type Address, type Hex } from 'viem'

const BASE_SEPOLIA_CHAIN_ID = 84532

/** What a client without a key sends in place of a signature. */
export const PLACEHOLDER_SIGNATURE: Hex = `0x${'00'.repeat(65)}`

/** From the calibration set: funded by Binance 76, sustained use since 2024. Key: a third party's. */
export const ESTABLISHED_ADDRESS: Address = '0xeA258496a9311Ffe29CDf920Ca0E8BB4B41c9F04'
/** From the calibration set: generated locally, zero history. Key: discarded. Has a fixture. */
export const FRESH_FIXTURE_ADDRESS: Address = '0xeB94Dd34439e017EBa695678265e44Ea12E16B97'

const KEYLESS_DEMO_ADDRESSES: readonly Address[] = [ESTABLISHED_ADDRESS, FRESH_FIXTURE_ADDRESS]

const TRANSFER_WITH_AUTHORIZATION = {
  TransferWithAuthorization: [
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'validAfter', type: 'uint256' },
    { name: 'validBefore', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const

type Authorization = {
  from: Address
  to: Address
  value: string
  validAfter: string
  validBefore: string
  nonce: Hex
}

type FacilitatorRequest = {
  paymentPayload: { network: string; payload: { signature: Hex; authorization: Authorization } }
  paymentRequirements: {
    asset: Address
    payTo: Address
    maxAmountRequired: string
    extra?: { name?: string; version?: string }
  }
}

export type FacilitatorOptions = {
  /** One line per settlement. Defaults to console.log. */
  log?: (line: string) => void
  /** Called once per simulated settlement, so a test can count them. */
  onSettle?: (payer: Address) => void
}

/** Null when the payment is good, otherwise the x402 invalidReason. */
async function rejectionReason({ paymentPayload, paymentRequirements }: FacilitatorRequest): Promise<string | null> {
  const { signature, authorization } = paymentPayload.payload
  const now = BigInt(Math.floor(Date.now() / 1000))
  if (!isAddressEqual(authorization.to, paymentRequirements.payTo)) return 'invalid_exact_evm_payload_recipient_mismatch'
  if (BigInt(authorization.value) < BigInt(paymentRequirements.maxAmountRequired)) return 'invalid_exact_evm_payload_authorization_value'
  if (BigInt(authorization.validBefore) <= now) return 'invalid_exact_evm_payload_authorization_valid_before'
  if (BigInt(authorization.validAfter) > now) return 'invalid_exact_evm_payload_authorization_valid_after'

  const isKeylessDemoPayer =
    signature === PLACEHOLDER_SIGNATURE &&
    KEYLESS_DEMO_ADDRESSES.some((address) => isAddressEqual(address, authorization.from))
  if (isKeylessDemoPayer) return null

  const signed = await verifyTypedData({
    address: authorization.from,
    domain: {
      name: paymentRequirements.extra?.name,
      version: paymentRequirements.extra?.version,
      chainId: BASE_SEPOLIA_CHAIN_ID,
      verifyingContract: paymentRequirements.asset,
    },
    types: TRANSFER_WITH_AUTHORIZATION,
    primaryType: 'TransferWithAuthorization',
    message: {
      from: authorization.from,
      to: authorization.to,
      value: BigInt(authorization.value),
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce,
    },
    signature,
  }).catch(() => false)
  return signed ? null : 'invalid_exact_evm_payload_signature'
}

export function stubFacilitator(options: FacilitatorOptions = {}): Router {
  const log = options.log ?? console.log
  const router = express.Router()
  router.use(express.json())

  router.post('/verify', (req: Request, res: Response) => {
    const body = req.body as FacilitatorRequest
    const payer = body.paymentPayload.payload.authorization.from
    void rejectionReason(body).then((invalidReason) => {
      res.json(invalidReason === null ? { isValid: true, payer } : { isValid: false, invalidReason, payer })
    })
  })

  router.post('/settle', (req: Request, res: Response) => {
    const { paymentPayload } = req.body as FacilitatorRequest
    const payer = paymentPayload.payload.authorization.from
    options.onSettle?.(payer)
    log(`[x402] ${payer.slice(0, 6)}…${payer.slice(-4)}  settled (SIMULATED, no funds moved)`)
    res.json({ success: true, simulated: true, transaction: '', network: paymentPayload.network, payer })
  })

  return router
}
