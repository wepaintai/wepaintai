import { WebhookCheckoutExpiredPayload$inboundSchema } from '@polar-sh/sdk/models/components/webhookcheckoutexpiredpayload'
import { WebhookCheckoutUpdatedPayload$inboundSchema } from '@polar-sh/sdk/models/components/webhookcheckoutupdatedpayload'
import { WebhookOrderPaidPayload$inboundSchema } from '@polar-sh/sdk/models/components/webhookorderpaidpayload'
import { WebhookOrderRefundedPayload$inboundSchema } from '@polar-sh/sdk/models/components/webhookorderrefundedpayload'
import { Webhook, WebhookVerificationError } from 'standardwebhooks'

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

function parseEvent(payload: unknown) {
  const type = (payload as { type?: unknown } | null)?.type
  switch (type) {
    case 'checkout.updated':
      return WebhookCheckoutUpdatedPayload$inboundSchema.parse(payload)
    case 'checkout.expired':
      return WebhookCheckoutExpiredPayload$inboundSchema.parse(payload)
    case 'order.paid':
      return WebhookOrderPaidPayload$inboundSchema.parse(payload)
    case 'order.refunded':
      return WebhookOrderRefundedPayload$inboundSchema.parse(payload)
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
 * This replaces `validateEvent` from `@polar-sh/sdk/webhooks`, which calls
 * Node's `Buffer`. Convex's default runtime has no `Buffer`, so it threw on
 * every delivery, and it only knows the legacy signing scheme.
 */
export function verifyPolarWebhook(body: string, headers: Record<string, string>, secret: string) {
  return parseEvent(verifySignature(body, headers, secret))
}
