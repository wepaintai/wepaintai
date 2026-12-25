import { httpAction, internalMutation, internalQuery } from './_generated/server'
import { v } from 'convex/values'
import { internal } from './_generated/api'
import {
  getTokenPackage,
  getTokenPackageDefinition,
  isTokenPackageKey,
  tokenPackageKeyValidator,
} from './polarPackages'
import { assertPositiveTokenAmount, isValidTokenBalance } from './tokenPolicy'
import { polarAlert, settleCheckout } from './polarReconcile'
import { verifyPolarWebhook, WebhookVerificationError } from './polarWebhookVerification'
import { sanitizeErrorMessage } from './replicate'

export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024 // 256 KB
export const CHECKOUT_RATE_WINDOW_MS = 60 * 60 * 1000 // 1 hour
export const MAX_CHECKOUTS_PER_WINDOW = 10

const unauthorizedResponse = () => new Response('Unauthorized', { status: 401 })
const malformedResponse = () => new Response('Bad Request', { status: 400 })
const payloadTooLargeResponse = () => new Response('Payload Too Large', { status: 413 })

function verificationHeaders(headers: Headers): Record<string, string> {
  return {
    'webhook-id': headers.get('webhook-id') ?? '',
    'webhook-timestamp': headers.get('webhook-timestamp') ?? '',
    'webhook-signature': headers.get('webhook-signature') ?? '',
  }
}

const ok = () => new Response('OK', { status: 200 })

async function readTextBodyWithCap(request: Request, maxBytes: number): Promise<string | null> {
  const declaredLength = request.headers.get('content-length')
  if (declaredLength !== null) {
    const declared = Number(declaredLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      return null
    }
  }
  if (!request.body) {
    return ''
  }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

// Polar webhook handler.
//
// Response policy: oversized bodies are 413, signature/verification failures are
// 401, events that fail Polar's schema are 400, and transient processing errors
// are 5xx so Polar retries. A validly signed event is never answered with a 4xx
// for business reasons (unknown checkout, mismatched product, ...): those return
// 200 and log a `[POLAR-ALERT]` line, because retrying an unchanged event cannot
// help.
export const handlePolarWebhook = httpAction(async (ctx, request) => {
  const webhookSecret = process.env.POLAR_WEBHOOK_SECRET
  if (!webhookSecret?.trim()) {
    console.error('[Polar Webhook] Webhook verification is not configured')
    return unauthorizedResponse()
  }

  const rawBody = await readTextBodyWithCap(request, MAX_WEBHOOK_BODY_BYTES)
  if (rawBody === null) {
    console.warn('[Polar Webhook] Rejected oversized webhook body')
    return payloadTooLargeResponse()
  }

  let event: ReturnType<typeof verifyPolarWebhook>
  try {
    event = verifyPolarWebhook(rawBody, verificationHeaders(request.headers), webhookSecret)
  } catch (error) {
    if (error instanceof WebhookVerificationError) {
      console.warn('[Polar Webhook] Webhook verification failed')
      return unauthorizedResponse()
    }
    console.warn('[Polar Webhook] Malformed webhook event rejected')
    return malformedResponse()
  }

  // Signed, but a type we don't act on. A non-2xx would make Polar retry it and
  // eventually disable the endpoint.
  if (event === null) return ok()

  try {
    if (event.type === 'checkout.updated' || event.type === 'checkout.expired') {
      const checkoutData = event.data
      // `checkout.expired` is its own event type; treat it as `expired` unless
      // Polar reports that the checkout actually settled.
      const status =
        event.type === 'checkout.expired' && checkoutData.status !== 'succeeded'
          ? 'expired'
          : checkoutData.status

      await settleCheckout(
        ctx,
        {
          id: checkoutData.id,
          status,
          productId: checkoutData.productId ?? null,
          amount: checkoutData.amount,
          discountAmount: checkoutData.discountAmount ?? undefined,
          netAmount: checkoutData.netAmount ?? undefined,
          taxAmount: checkoutData.taxAmount ?? null,
          totalAmount: checkoutData.totalAmount ?? undefined,
          taxBehavior: checkoutData.taxBehavior ?? null,
          currency: checkoutData.currency,
          externalCustomerId: checkoutData.externalCustomerId ?? null,
        },
        event.type
      )
      return ok()
    }

    if (event.type === 'order.paid') {
      const order = event.data
      // Only one-time purchases created by our checkout flow are fulfilled.
      // The order itself is only a trigger: tokens are granted after the
      // authoritative checkout is re-fetched from Polar and validated through
      // the same idempotent completion, keyed on the checkout id.
      if (!order.paid || order.billingReason !== 'purchase' || !order.checkoutId) {
        return ok()
      }

      const outcome = await ctx.runAction(internal.polarReconcile.reconcileCheckout, {
        checkoutId: order.checkoutId,
        source: 'order.paid',
      })
      if (outcome === 'retry') {
        return new Response('Service Unavailable', { status: 503 })
      }
      return ok()
    }

    if (event.type === 'order.refunded') {
      const order = event.data
      const refundedAmount = order.refundedAmount ?? 0
      if (!order.checkoutId) {
        polarAlert('Refunded order has no checkoutId', {
          orderId: order.id,
          refundedAmount,
        })
        return ok()
      }

      await ctx.runMutation(internal.polarWebhook.recordOrderRefund, {
        checkoutId: order.checkoutId,
        orderId: order.id,
        refundedAmount,
        orderNetAmount: typeof order.netAmount === 'number' ? order.netAmount : undefined,
        orderStatus: typeof order.status === 'string' ? order.status : undefined,
      })
      return ok()
    }

    return ok()
  } catch (error) {
    console.error('[Polar Webhook] Webhook processing failed', {
      eventType: event.type,
      message: sanitizeErrorMessage(error),
    })
    return new Response('Internal Server Error', { status: 500 })
  }
})

// Rate-limit checkout creation per user via the `by_user` index.
export const checkCheckoutRateLimit = internalQuery({
  args: {
    userId: v.id('users'),
  },
  handler: async (ctx, args) => {
    const windowStart = Date.now() - CHECKOUT_RATE_WINDOW_MS
    const recent = await ctx.db
      .query('polarPurchases')
      .withIndex('by_user', (q) => q.eq('userId', args.userId))
      .order('desc')
      .take(MAX_CHECKOUTS_PER_WINDOW)
    const countInWindow = recent.filter((purchase) => purchase.createdAt >= windowStart).length
    return { allowed: countInWindow < MAX_CHECKOUTS_PER_WINDOW }
  },
})

// Internal mutation to create a pending purchase
export const createPendingPurchase = internalMutation({
  args: {
    userId: v.id('users'),
    checkoutId: v.string(),
    packageKey: tokenPackageKeyValidator,
  },
  handler: async (ctx, args) => {
    const tokenPackage = getTokenPackage(args.packageKey)
    const existingPurchase = await ctx.db
      .query('polarPurchases')
      .withIndex('by_checkout', (q) => q.eq('checkoutId', args.checkoutId))
      .first()

    if (existingPurchase) {
      throw new Error('Checkout already registered')
    }

    return await ctx.db.insert('polarPurchases', {
      userId: args.userId,
      checkoutId: args.checkoutId,
      packageKey: tokenPackage.key,
      productId: tokenPackage.productId,
      productName: tokenPackage.name,
      amount: tokenPackage.amount,
      currency: tokenPackage.currency,
      tokens: tokenPackage.tokens,
      status: 'pending',
      createdAt: Date.now(),
    })
  },
})

export const purchaseFailureReasonValidator = v.union(
  v.literal('checkout_failed'),
  v.literal('checkout_expired'),
  v.literal('validation_rejected'),
  v.literal('reconcile_timeout')
)

// Only `pending` purchases can move to `failed`. A `completed` purchase is
// never reverted, so late or out-of-order failure events are no-ops.
export const markPurchaseFailed = internalMutation({
  args: {
    checkoutId: v.string(),
    reason: purchaseFailureReasonValidator,
    paidSignalAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const purchase = await ctx.db
      .query('polarPurchases')
      .withIndex('by_checkout', (q) => q.eq('checkoutId', args.checkoutId))
      .first()

    if (!purchase) {
      return { updated: false as const, status: null }
    }

    // A late failure event or a lookup started before order.paid must not
    // cancel its verification. Only a matching timeout or rejection can.
    if (purchase.status !== 'pending' || purchase.paidSignalAt !== args.paidSignalAt) {
      return { updated: false as const, status: purchase.status }
    }

    await ctx.db.patch(purchase._id, {
      status: 'failed',
      nextCheckAt: undefined,
      failureReason: args.reason,
      failedAt: Date.now(),
    })
    return { updated: true as const, status: 'failed' as const }
  },
})

export const validateAndCompletePurchase = internalMutation({
  args: {
    checkoutId: v.string(),
    status: v.string(),
    productId: v.string(),
    amount: v.number(),
    discountAmount: v.optional(v.number()),
    netAmount: v.optional(v.number()),
    taxAmount: v.optional(v.number()),
    totalAmount: v.optional(v.number()),
    taxBehavior: v.optional(v.string()),
    currency: v.string(),
    externalCustomerId: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args) => {
    const purchase = await ctx.db
      .query('polarPurchases')
      .withIndex('by_checkout', (q) => q.eq('checkoutId', args.checkoutId))
      .first()

    if (!purchase) {
      return { outcome: 'rejected' as const, reason: 'checkout' as const }
    }

    if (args.status !== 'succeeded') {
      return { outcome: 'rejected' as const, reason: 'status' as const }
    }

    if (!purchase.packageKey || !isTokenPackageKey(purchase.packageKey)) {
      return { outcome: 'rejected' as const, reason: 'package' as const }
    }

    const definition = getTokenPackageDefinition(purchase.packageKey)
    if (
      purchase.tokens !== definition.tokens ||
      purchase.amount !== definition.amount ||
      purchase.currency.toLowerCase() !== definition.currency ||
      !purchase.productId.trim()
    ) {
      return { outcome: 'rejected' as const, reason: 'package' as const }
    }

    if (args.productId !== purchase.productId) {
      return { outcome: 'rejected' as const, reason: 'product' as const }
    }

    if (args.amount !== purchase.amount) {
      return { outcome: 'rejected' as const, reason: 'amount' as const }
    }

    if (args.discountAmount !== undefined && args.discountAmount !== 0) {
      return { outcome: 'rejected' as const, reason: 'discount' as const }
    }

    if (args.netAmount !== undefined) {
      const isTaxInclusive =
        args.taxBehavior === 'inclusive' &&
        args.taxAmount !== undefined &&
        Number.isFinite(args.taxAmount) &&
        args.taxAmount >= 0
      const netValid = isTaxInclusive
        ? args.netAmount + args.taxAmount! === purchase.amount &&
          (args.totalAmount === undefined || args.totalAmount === purchase.amount)
        : args.netAmount === purchase.amount
      if (!netValid) {
        return { outcome: 'rejected' as const, reason: 'net_amount' as const }
      }
    }

    if (args.currency.toLowerCase() !== purchase.currency.toLowerCase()) {
      return { outcome: 'rejected' as const, reason: 'currency' as const }
    }

    if (args.externalCustomerId !== String(purchase.userId)) {
      return { outcome: 'rejected' as const, reason: 'user' as const }
    }

    // A validated `succeeded` checkout completes from `pending` or `failed`:
    // Polar may deliver `failed` before a retried payment succeeds, or deliver
    // events out of order. Only `completed` is terminal.
    if (purchase.status === 'completed') {
      return { outcome: 'duplicate' as const }
    }

    const operationKey = `polar-purchase:${args.checkoutId}`
    const existingByKey = await ctx.db
      .query('tokenTransactions')
      .withIndex('by_user_operation', (q) =>
        q.eq('userId', purchase.userId).eq('operationKey', operationKey)
      )
      .first()

    const existingTransaction =
      existingByKey ??
      (await ctx.db
        .query('tokenTransactions')
        .withIndex('by_user', (q) => q.eq('userId', purchase.userId))
        .filter((q) =>
          q.and(
            q.eq(q.field('type'), 'purchase'),
            q.eq(q.field('metadata.polarCheckoutId'), args.checkoutId)
          )
        )
        .first())

    const completion = {
      status: 'completed' as const,
      completedAt: Date.now(),
      nextCheckAt: undefined,
      failureReason: undefined,
      failedAt: undefined,
    }
    if (existingTransaction) {
      await ctx.db.patch(purchase._id, completion)
      return { outcome: 'duplicate' as const }
    }

    const tokens = assertPositiveTokenAmount(purchase.tokens, 'Purchase tokens')
    const user = await ctx.db.get(purchase.userId)
    if (!user) {
      return { outcome: 'rejected' as const, reason: 'user_missing' as const }
    }

    const currentTokens = user.tokens ?? 0
    if (!isValidTokenBalance(currentTokens) || !isValidTokenBalance(currentTokens + tokens)) {
      return { outcome: 'rejected' as const, reason: 'invalid_balance' as const }
    }
    const newBalance = currentTokens + tokens

    await ctx.db.patch(purchase.userId, {
      tokens: newBalance,
      updatedAt: Date.now(),
    })
    await ctx.db.insert('tokenTransactions', {
      userId: purchase.userId,
      operationKey,
      type: 'purchase',
      amount: tokens,
      balance: newBalance,
      description: `Purchased ${definition.name}`,
      metadata: {
        polarCheckoutId: args.checkoutId,
        polarProductId: purchase.productId,
      },
      createdAt: Date.now(),
    })
    await ctx.db.patch(purchase._id, completion)

    return { outcome: 'credited' as const, newBalance }
  },
})

// Idempotently record a Polar order refund clawback. Emits `[POLAR-ALERT]` for
// operator visibility and safely clamps deductions at the user's current
// balance so balances never go negative and webhooks never crash when tokens
// have already been spent.
export const recordOrderRefund = internalMutation({
  args: {
    checkoutId: v.string(),
    orderId: v.string(),
    refundedAmount: v.number(),
    orderNetAmount: v.optional(v.number()),
    orderStatus: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const purchase = await ctx.db
      .query('polarPurchases')
      .withIndex('by_checkout', (q) => q.eq('checkoutId', args.checkoutId))
      .first()

    if (!purchase) {
      polarAlert('Order refund references an unknown checkout', {
        checkoutId: args.checkoutId,
        orderId: args.orderId,
      })
      return { outcome: 'ignored' as const, reason: 'checkout' as const }
    }

    if (purchase.status !== 'completed') {
      polarAlert('Order refund received for non-completed purchase', {
        checkoutId: args.checkoutId,
        orderId: args.orderId,
        status: purchase.status,
      })
      return { outcome: 'ignored' as const, reason: 'not_completed' as const }
    }

    if (!Number.isFinite(args.refundedAmount) || args.refundedAmount <= 0) {
      polarAlert('Order refund has non-positive refunded amount', {
        checkoutId: args.checkoutId,
        orderId: args.orderId,
        refundedAmount: Number.isFinite(args.refundedAmount) ? args.refundedAmount : null,
      })
      return { outcome: 'ignored' as const, reason: 'amount' as const }
    }

    const user = await ctx.db.get(purchase.userId)
    if (!user) {
      polarAlert('Order refund user not found', {
        checkoutId: args.checkoutId,
        orderId: args.orderId,
      })
      return { outcome: 'ignored' as const, reason: 'user_missing' as const }
    }

    // Polar's `order.refundedAmount` is cumulative net (before taxes), so use
    // `orderNetAmount` as the denominator when available (e.g. tax-inclusive
    // EU/UK orders), and treat `orderStatus === 'refunded'` as a full refund.
    const denominator =
      args.orderNetAmount !== undefined && Number.isFinite(args.orderNetAmount) && args.orderNetAmount > 0
        ? args.orderNetAmount
        : purchase.amount
    const ratio =
      args.orderStatus === 'refunded'
        ? 1
        : denominator > 0
          ? Math.min(1, args.refundedAmount / denominator)
          : 1
    const cumulativeTargetTokens = Math.min(
      purchase.tokens,
      Math.max(1, Math.round(purchase.tokens * ratio))
    )

    const previousTargetTokens = purchase.refundedTargetTokens ?? 0
    const deltaTargetTokens = cumulativeTargetTokens - previousTargetTokens
    const operationKey = `polar-refund:${args.checkoutId}:${cumulativeTargetTokens}`

    if (deltaTargetTokens <= 0) {
      return { outcome: 'duplicate' as const }
    }

    const existingRefund = await ctx.db
      .query('tokenTransactions')
      .withIndex('by_user_operation', (q) =>
        q.eq('userId', purchase.userId).eq('operationKey', operationKey)
      )
      .first()
    if (existingRefund) {
      return { outcome: 'duplicate' as const }
    }

    const currentTokens = user.tokens ?? 0
    if (!isValidTokenBalance(currentTokens)) {
      polarAlert('Order refund skipped deduction due to invalid stored balance', {
        checkoutId: args.checkoutId,
        orderId: args.orderId,
        targetTokens: deltaTargetTokens,
      })
      return { outcome: 'ignored' as const, reason: 'invalid_balance' as const }
    }

    const deducted = Math.min(currentTokens, deltaTargetTokens)
    const shortfall = deltaTargetTokens - deducted
    const newBalance = currentTokens - deducted
    const now = Date.now()

    if (deducted > 0) {
      await ctx.db.patch(purchase.userId, {
        tokens: newBalance,
        updatedAt: now,
      })
    }

    await ctx.db.patch(purchase._id, {
      refundedAmount: Math.max(purchase.refundedAmount ?? 0, args.refundedAmount),
      refundedTargetTokens: cumulativeTargetTokens,
    })

    await ctx.db.insert('tokenTransactions', {
      userId: purchase.userId,
      operationKey,
      type: 'refund',
      amount: -deducted,
      balance: newBalance,
      description:
        shortfall > 0
          ? `Purchase refund clawback (${deducted}/${deltaTargetTokens} tokens recovered; ${shortfall} already spent)`
          : `Purchase refund clawback (${deducted} tokens)`,
      metadata: {
        polarCheckoutId: args.checkoutId,
        polarProductId: purchase.productId,
      },
      createdAt: now,
    })

    polarAlert('Polar order refunded; token clawback recorded', {
      checkoutId: args.checkoutId,
      orderId: args.orderId,
      refundedAmount: args.refundedAmount,
      targetTokens: deltaTargetTokens,
      cumulativeTargetTokens,
      deductedTokens: deducted,
      shortfallTokens: shortfall,
    })

    return { outcome: 'clawed_back' as const, deducted, shortfall, newBalance }
  },
})
