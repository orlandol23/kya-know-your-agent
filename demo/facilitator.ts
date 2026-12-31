/**
 * The stub facilitator: what the x402 resource server asks a facilitator to do,
 * answered in process so the demo needs no testnet funds. settle() moves
 * nothing. verify() is NOT a rubber stamp: it recovers the EIP-3009 signature,
 * because a stub that approves everything would hide the one thing the mount
 * order is there to show, that an unsigned payment never reaches the gate.
 *
 * The exception is explicit. Two demo addresses have no key available: the
 * established one belongs to a third party and the offline fresh one had its
 * key discarded. Those two, and only with the all-zero placeholder signature,
 * are accepted. Nothing outside this process accepts them.
 */

import type { FacilitatorClient } from '@x402/core/server'
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types'
import { isAddressEqual, verifyTypedData, type Address, type Hex } from 'viem'

/** Base Sepolia, as x402 v2 names networks (CAIP-2). */
export const NETWORK = 'eip155:84532'
const CHAIN_ID = 84532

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

/** The `payload` of an exact-scheme EIP-3009 payment. */
export type ExactPayload = { signature: Hex; authorization: Authorization }

export type StubFacilitatorOptions = {
  /** One line per settlement. Defaults to console.log. */
  log?: (line: string) => void
  /** Called once per simulated settlement, so a test can count them. */
  onSettle?: (payer: Address) => void
}

/** Null when the payment is good, otherwise the x402 invalidReason. */
async function rejectionReason(
  { signature, authorization }: ExactPayload,
  requirements: PaymentRequirements,
): Promise<string | null> {
  const now = BigInt(Math.floor(Date.now() / 1000))
  if (!isAddressEqual(authorization.to, requirements.payTo as Address)) return 'invalid_exact_evm_payload_recipient_mismatch'
  if (BigInt(authorization.value) < BigInt(requirements.amount)) return 'invalid_exact_evm_payload_authorization_value'
  if (BigInt(authorization.validBefore) <= now) return 'invalid_exact_evm_payload_authorization_valid_before'
  if (BigInt(authorization.validAfter) > now) return 'invalid_exact_evm_payload_authorization_valid_after'

  const isKeylessDemoPayer =
    signature === PLACEHOLDER_SIGNATURE &&
    KEYLESS_DEMO_ADDRESSES.some((address) => isAddressEqual(address, authorization.from))
  if (isKeylessDemoPayer) return null

  const isSigned = await verifyTypedData({
    address: authorization.from,
    domain: {
      name: String(requirements.extra.name),
      version: String(requirements.extra.version),
      chainId: CHAIN_ID,
      verifyingContract: requirements.asset as Address,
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
  return isSigned ? null : 'invalid_exact_evm_payload_signature'
}

/** The payload as this stub reads it, or null when it is not an EIP-3009 payment. */
function exactPayload({ payload }: PaymentPayload): ExactPayload | null {
  return payload.authorization !== null && typeof payload.authorization === 'object' ? (payload as ExactPayload) : null
}

export function stubFacilitator(options: StubFacilitatorOptions = {}): FacilitatorClient {
  const log = options.log ?? console.log

  return {
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: 'exact', network: NETWORK }], extensions: [], signers: {} }
    },

    async verify(payment, requirements) {
      const payload = exactPayload(payment)
      if (payload === null) return { isValid: false, invalidReason: 'invalid_payload' }
      // A field of the wrong shape throws on the way to viem: refused, like any other bad payment.
      const invalidReason = await rejectionReason(payload, requirements).catch(() => 'invalid_payload')
      const { from: payer } = payload.authorization
      return invalidReason === null ? { isValid: true, payer } : { isValid: false, invalidReason, payer }
    },

    async settle(payment) {
      const payer = (payment.payload as ExactPayload).authorization.from
      options.onSettle?.(payer)
      log(`[x402] ${payer.slice(0, 6)}…${payer.slice(-4)}  settled (SIMULATED, no funds moved)`)
      return { success: true, transaction: '', network: NETWORK, payer, extra: { simulated: true } }
    },
  }
}
