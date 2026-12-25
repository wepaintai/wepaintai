import { Webhook, WebhookVerificationError } from 'standardwebhooks'
import { parseCheckout } from './polarReconcile'

export { WebhookVerificationError }

const STANDARD_SECRET_PREFIX = 'whsec_'

/**
 * Verifiers for both of Polar's signing schemes. The secret alone does not say
 * which one applies:
 * - Secrets generated before 2026-09-08 sign with the UTF-8 bytes of the whole
 *   secret string.
 * - Later ones follow Standard Webhooks: the key is the base64-decoded part
 *   after `whsec_`.
 */
function verifiersForSecret(secret: string): Webhook[] {
  const verifiers = [new Webhook(new TextEncoder().encode(secret), { format: 'raw' })]
  // An empty key would make signatures forgeable, so require some key material.
  if (secret.startsWith(STANDARD_SECRET_PREFIX) && secret.length > STANDARD_SECRET_PREFIX.length) {
    try {
      verifiers.push(new Webhook(secret))
    } catch {
      // Not valid base64, so it can only be a legacy secret.
    }
  }
  return verifiers
}

function verifySignature(body: string, headers: Record<string, string>, secret: string): unknown {
  let failure: unknown
  for (const verifier of verifiersForSecret(secret)) {
    try {
      return verifier.verify(body, headers)
    } catch (error) {
      if (!(error instanceof WebhookVerificationError)) throw error
      failure = error
    }
  }
  throw failure
}

function parseOrder(data: unknown) {
  if (!data || typeof data !== 'object') return null
  const { id, paid, billing_reason, checkout_id, refunded_amount, net_amount, status } =
    data as Record<string, unknown>
  if (
    typeof id !== 'string' ||
    !id ||
    typeof paid !== 'boolean' ||
    typeof billing_reason !== 'string' ||
    (checkout_id != null && typeof checkout_id !== 'string') ||
    (refunded_amount != null && !Number.isFinite(refunded_amount)) ||
    (net_amount != null && !Number.isFinite(net_amount))
  ) {
    return null
  }
  return {
    id,
    paid,
    billingReason: billing_reason,
    checkoutId: checkout_id ?? null,
    refundedAmount: (refunded_amount as number | null | undefined) ?? 0,
    netAmount: (net_amount as number | null | undefined) ?? undefined,
    status: typeof status === 'string' ? status : undefined,
  }
}

function required<T>(value: T | null, type: string): T {
  if (value === null) throw new Error(`Malformed ${type} event`)
  return value
}

// Reads only the fields we use instead of validating Polar's full schema, whose
// fields change with each quarterly API version.
function parseEvent(payload: unknown) {
  const { type, data } = (payload ?? {}) as { type?: unknown; data?: unknown }
  switch (type) {
    case 'checkout.updated':
    case 'checkout.expired':
      return { type, data: required(parseCheckout(data), type) }
    case 'order.paid':
    case 'order.refunded':
      return { type, data: required(parseOrder(data), type) }
    default:
      if (typeof type !== 'string') throw new Error('Webhook event has no type')
      return null
  }
}

/**
 * Verify and parse a Polar webhook. Returns null for a validly signed event of
 * a type we don't handle. Throws WebhookVerificationError when the signature is
 * bad, and any other error when the signed payload is malformed.
 *
 * We don't use `validateEvent` from `@polar-sh/sdk`: it needs Node's `Buffer`,
 * which Convex's default runtime doesn't provide.
 */
export function verifyPolarWebhook(body: string, headers: Record<string, string>, secret: string) {
  return parseEvent(verifySignature(body, headers, secret))
}
