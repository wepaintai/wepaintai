import { v } from 'convex/values'
import { internal } from './_generated/api'
import type { Doc } from './_generated/dataModel'
import { type ActionCtx, internalAction, internalMutation } from './_generated/server'
import { fetchWithTimeout, sanitizeErrorMessage } from './replicate'

// Purchases still `pending` this long after checkout creation are re-checked
// against Polar, in case a webhook delivery was lost.
export const RECONCILE_STALE_AFTER_MS = 30 * 60 * 1000
// A signed paid signal gets its own window even if the checkout is old.
// A later validated succeeded checkout can still complete a timed-out row.
export const RECONCILE_GIVE_UP_AFTER_MS = 24 * 60 * 60 * 1000
export const RECONCILE_BATCH_SIZE = 25
// Leave room for clock jitter between 15-minute cron runs.
const RECHECK_DELAY_MS = 10 * 60 * 1000
const POLAR_FETCH_TIMEOUT_MS = 10_000

export interface CheckoutSnapshot {
  id: string
  status: string
  productId: string | null
  amount: number
  discountAmount?: number
  netAmount?: number
  taxAmount?: number | null
  totalAmount?: number
  taxBehavior?: string | null
  currency: string
  externalCustomerId: string | null
}

export type SettlementOutcome = 'credited' | 'duplicate' | 'rejected' | 'closed' | 'ignored'

type AlertDetails = Record<string, string | number | null>

// Alert lines carry identifiers and reasons only, never payloads or secrets.
export function polarAlert(message: string, details: AlertDetails) {
  console.error(`[POLAR-ALERT] ${message}`, details)
}

/**
 * Applies an authoritative checkout state to the matching purchase. Shared by
 * the webhook handler and reconciliation so both use the same validation and
 * the same idempotent completion keyed on the checkout id.
 */
export async function settleCheckout(
  ctx: ActionCtx,
  checkout: CheckoutSnapshot,
  source: string
): Promise<SettlementOutcome> {
  if (checkout.status === 'failed' || checkout.status === 'expired') {
    const result = await ctx.runMutation(internal.polarWebhook.markPurchaseFailed, {
      checkoutId: checkout.id,
      reason: checkout.status === 'expired' ? 'checkout_expired' : 'checkout_failed',
    })
    if (result.status === 'completed') {
      console.warn('[Polar] Ignoring terminal checkout status for a completed purchase', {
        checkoutId: checkout.id,
        status: checkout.status,
        source,
      })
    }
    // A failure can race a paid signal or be stale at the provider. The
    // mutation keeps that purchase pending until verification times out.
    return result.status === 'pending' ? 'ignored' : 'closed'
  }

  // Only credit tokens once payment has settled (`succeeded`). Polar emits
  // `confirmed` when the customer submits payment details, before capture/3DS
  // completes; crediting on `confirmed` risks granting tokens for checkouts
  // that subsequently fail.
  if (checkout.status !== 'succeeded') {
    return 'ignored'
  }

  if (!checkout.productId) {
    polarAlert('Succeeded checkout has no product; not credited', {
      checkoutId: checkout.id,
      reason: 'product',
      source,
    })
    return 'rejected'
  }

  const result = await ctx.runMutation(internal.polarWebhook.validateAndCompletePurchase, {
    checkoutId: checkout.id,
    status: checkout.status,
    productId: checkout.productId,
    amount: checkout.amount,
    discountAmount: checkout.discountAmount,
    netAmount: checkout.netAmount,
    taxAmount: checkout.taxAmount ?? undefined,
    totalAmount: checkout.totalAmount,
    taxBehavior: checkout.taxBehavior ?? undefined,
    currency: checkout.currency,
    externalCustomerId: checkout.externalCustomerId,
  })

  if (result.outcome === 'rejected') {
    polarAlert('Succeeded checkout failed validation; not credited', {
      checkoutId: checkout.id,
      reason: result.reason,
      source,
    })
    return 'rejected'
  }

  return result.outcome
}

type PolarApiConfig = { apiKey: string; baseUrl: string }

function getPolarApiConfig(): PolarApiConfig | null {
  const apiKey = process.env.POLAR_API_KEY?.trim()
  if (!apiKey) {
    return null
  }
  const baseUrl = (process.env.POLAR_API_BASE_URL || 'https://sandbox-api.polar.sh').replace(
    /\/+$/,
    ''
  )
  return { apiKey, baseUrl }
}

type FetchCheckoutResult =
  | { kind: 'ok'; checkout: CheckoutSnapshot }
  | { kind: 'not_found' }
  | { kind: 'unauthorized' }
  | { kind: 'rate_limited' }
  | { kind: 'error' }

/** Reads only the fields we use, so it accepts every supported Polar API version. */
export function parseCheckout(body: unknown): CheckoutSnapshot | null {
  if (!body || typeof body !== 'object') {
    return null
  }
  const record = body as Record<string, unknown>
  if (
    typeof record.id !== 'string' ||
    !record.id ||
    typeof record.status !== 'string' ||
    typeof record.amount !== 'number' ||
    !Number.isFinite(record.amount) ||
    typeof record.currency !== 'string' ||
    (record.discount_amount != null &&
      (typeof record.discount_amount !== 'number' || !Number.isFinite(record.discount_amount))) ||
    (record.net_amount != null &&
      (typeof record.net_amount !== 'number' || !Number.isFinite(record.net_amount))) ||
    (record.tax_amount != null &&
      (typeof record.tax_amount !== 'number' || !Number.isFinite(record.tax_amount))) ||
    (record.total_amount != null &&
      (typeof record.total_amount !== 'number' || !Number.isFinite(record.total_amount))) ||
    (record.tax_behavior != null && typeof record.tax_behavior !== 'string') ||
    (record.product_id != null && typeof record.product_id !== 'string') ||
    (record.external_customer_id != null && typeof record.external_customer_id !== 'string')
  ) {
    return null
  }
  return {
    id: record.id,
    status: record.status,
    productId: (record.product_id as string | null | undefined) ?? null,
    amount: record.amount,
    discountAmount:
      typeof record.discount_amount === 'number' ? record.discount_amount : undefined,
    netAmount: typeof record.net_amount === 'number' ? record.net_amount : undefined,
    taxAmount: typeof record.tax_amount === 'number' ? record.tax_amount : null,
    totalAmount: typeof record.total_amount === 'number' ? record.total_amount : undefined,
    taxBehavior: typeof record.tax_behavior === 'string' ? record.tax_behavior : null,
    currency: record.currency,
    externalCustomerId: (record.external_customer_id as string | null | undefined) ?? null,
  }
}

async function fetchCheckout(
  config: PolarApiConfig,
  checkoutId: string
): Promise<FetchCheckoutResult> {
  try {
    const response = await fetchWithTimeout(
      `${config.baseUrl}/v1/checkouts/${encodeURIComponent(checkoutId)}`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
      },
      POLAR_FETCH_TIMEOUT_MS
    )
    if (response.status === 401 || response.status === 403) {
      return { kind: 'unauthorized' }
    }
    if (response.status === 429) {
      console.warn('[Polar Reconcile] Rate limited by Polar API', { checkoutId })
      return { kind: 'rate_limited' }
    }
    if (response.status === 404) {
      return { kind: 'not_found' }
    }
    if (!response.ok) {
      console.warn('[Polar Reconcile] Checkout lookup failed', {
        checkoutId,
        status: response.status,
      })
      return { kind: 'error' }
    }
    const checkout = parseCheckout(await response.json())
    if (!checkout || checkout.id !== checkoutId) {
      polarAlert('Polar returned an unexpected checkout shape', {
        checkoutId,
        reason: 'malformed',
      })
      return { kind: 'error' }
    }
    return { kind: 'ok', checkout }
  } catch (error) {
    console.warn('[Polar Reconcile] Checkout lookup errored', {
      checkoutId,
      message: sanitizeErrorMessage(error),
    })
    return { kind: 'error' }
  }
}

type PurchaseSummary = Pick<
  Doc<'polarPurchases'>,
  'checkoutId' | 'status' | 'createdAt' | 'paidSignalAt'
>

function summarize({ checkoutId, status, createdAt, paidSignalAt }: PurchaseSummary) {
  return { checkoutId, status, createdAt, paidSignalAt }
}

type ReconcileResult = 'settled' | 'pending' | 'retry' | 'unauthorized' | 'rate_limited'

async function reconcilePurchase(
  ctx: ActionCtx,
  config: PolarApiConfig,
  purchase: PurchaseSummary,
  source: string,
  now: number
): Promise<ReconcileResult> {
  const checkoutId = purchase.checkoutId
  const pastGiveUp =
    purchase.status === 'pending' &&
    now - (purchase.paidSignalAt ?? purchase.createdAt) >= RECONCILE_GIVE_UP_AFTER_MS

  const giveUp = async (reason: string): Promise<ReconcileResult> => {
    const result = await ctx.runMutation(internal.polarWebhook.markPurchaseFailed, {
      checkoutId,
      reason: 'reconcile_timeout',
      paidSignalAt: purchase.paidSignalAt,
    })
    if (result.updated) {
      polarAlert('Purchase verification timed out; marked failed', { checkoutId, reason, source })
    }
    return result.status === 'pending' ? 'pending' : 'settled'
  }

  const fetched = await fetchCheckout(config, checkoutId)
  if (fetched.kind === 'unauthorized') {
    polarAlert('Polar API rejected the API key during reconciliation', {
      checkoutId,
      reason: 'unauthorized',
      source,
    })
    if (pastGiveUp) await giveUp('unauthorized')
    return 'unauthorized'
  }
  if (fetched.kind === 'rate_limited') {
    if (pastGiveUp) await giveUp('rate_limited')
    return 'rate_limited'
  }
  if (fetched.kind === 'not_found') {
    if (pastGiveUp) {
      return await giveUp('not_found')
    }
    polarAlert('Checkout not found at Polar', { checkoutId, reason: 'not_found', source })
    return 'pending'
  }
  if (fetched.kind === 'error') {
    return pastGiveUp ? await giveUp('lookup_error') : 'retry'
  }

  let outcome: SettlementOutcome
  try {
    outcome = await settleCheckout(ctx, fetched.checkout, source)
  } catch (error) {
    // A persistent write failure also needs review.
    if (pastGiveUp) return await giveUp('settlement_error')
    throw error
  }
  if (outcome === 'rejected') {
    // A succeeded checkout that fails validation will fail again on every run;
    // take it out of the pending queue (the alert was already logged).
    const result = await ctx.runMutation(internal.polarWebhook.markPurchaseFailed, {
      checkoutId,
      reason: 'validation_rejected',
      paidSignalAt: purchase.paidSignalAt,
    })
    return result.status === 'pending' ? 'pending' : 'settled'
  }
  if (outcome === 'ignored') {
    return pastGiveUp ? await giveUp(`status_${fetched.checkout.status}`) : 'pending'
  }
  return 'settled'
}

// Pick the earliest due time across first checks (including legacy rows)
// and retries. Reserve just one row before its lookup. An aborted sweep or
// rejected API key then leaves the other rows at the front of the queue.
export const claimNextDuePurchase = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now()
    const unchecked = await ctx.db
      .query('polarPurchases')
      .withIndex('by_status_next_check_created', (q) =>
        q
          .eq('status', 'pending')
          .eq('nextCheckAt', undefined)
          .lt('createdAt', now - RECONCILE_STALE_AFTER_MS)
      )
      .first()
    const retry = await ctx.db
      .query('polarPurchases')
      .withIndex('by_status_next_check_created', (q) =>
        q.eq('status', 'pending').gt('nextCheckAt', undefined).lte('nextCheckAt', now)
      )
      .first()
    const purchase =
      unchecked &&
      (retry?.nextCheckAt === undefined ||
        unchecked.createdAt + RECONCILE_STALE_AFTER_MS <= retry.nextCheckAt)
        ? unchecked
        : retry
    if (!purchase) return null
    await ctx.db.patch(purchase._id, { nextCheckAt: now + RECHECK_DELAY_MS })
    return summarize(purchase)
  },
})

// Commit the retry before the HTTP lookup, even when the API key is missing.
// Replaying the same paid signal must never extend the verification window.
export const recordPaidSignal = internalMutation({
  args: { checkoutId: v.string() },
  handler: async (ctx, args) => {
    const purchase = await ctx.db
      .query('polarPurchases')
      .withIndex('by_checkout', (q) => q.eq('checkoutId', args.checkoutId))
      .first()
    if (!purchase) return null
    if (purchase.status === 'completed' || purchase.paidSignalAt !== undefined) {
      return summarize(purchase)
    }

    const now = Date.now()
    const retry = {
      status: 'pending' as const,
      failedAt: undefined,
      failureReason: undefined,
      paidSignalAt: now,
      nextCheckAt: now,
    }
    await ctx.db.patch(purchase._id, retry)
    return summarize({ ...purchase, ...retry })
  },
})

/**
 * Re-checks one checkout against Polar and settles it. Used by the `order.paid`
 * webhook. Returns `retry` when Polar could not be reached, so the webhook can
 * answer 5xx and let Polar redeliver.
 */
export const reconcileCheckout = internalAction({
  args: {
    checkoutId: v.string(),
    source: v.string(),
  },
  handler: async (ctx, args): Promise<'settled' | 'skipped' | 'retry'> => {
    const purchase = await ctx.runMutation(internal.polarReconcile.recordPaidSignal, {
      checkoutId: args.checkoutId,
    })
    if (!purchase) {
      polarAlert('Paid order references an unknown checkout', {
        checkoutId: args.checkoutId,
        reason: 'checkout',
        source: args.source,
      })
      return 'skipped'
    }
    if (purchase.status === 'completed') {
      return 'skipped'
    }

    const config = getPolarApiConfig()
    if (!config) {
      polarAlert('POLAR_API_KEY is not configured; cannot verify paid order', {
        checkoutId: args.checkoutId,
        reason: 'unconfigured',
        source: args.source,
      })
      return 'skipped'
    }

    const result = await reconcilePurchase(ctx, config, purchase, args.source, Date.now())
    // Only transient lookup or rate-limit failures are worth a redelivery. A
    // rejected API key will not fix itself (the alert is already logged); the
    // cron settles the purchase once the key is corrected.
    if (result === 'retry' || result === 'rate_limited') {
      return 'retry'
    }
    return result === 'settled' ? 'settled' : 'skipped'
  },
})

/**
 * Cron: settles purchases stuck in `pending` (for example after a lost
 * webhook delivery) by asking Polar for the authoritative checkout state.
 */
export const reconcilePendingPurchases = internalAction({
  args: {},
  handler: async (ctx) => {
    const config = getPolarApiConfig()
    if (!config) {
      console.warn('[Polar Reconcile] POLAR_API_KEY is not configured; skipping reconciliation')
      return { skipped: true as const, checked: 0, settled: 0 }
    }

    let checked = 0
    let settled = 0
    while (checked < RECONCILE_BATCH_SIZE) {
      const purchase = await ctx.runMutation(internal.polarReconcile.claimNextDuePurchase, {})
      if (!purchase) break
      checked += 1
      try {
        const result = await reconcilePurchase(ctx, config, purchase, 'reconcile', Date.now())
        if (result === 'unauthorized' || result === 'rate_limited') {
          // A bad key or rate limit fails for every row; stop instead of hammering the API.
          break
        }
        if (result === 'settled') {
          settled += 1
        }
      } catch (error) {
        console.error('[Polar Reconcile] Failed to reconcile purchase', {
          checkoutId: purchase.checkoutId,
          message: sanitizeErrorMessage(error),
        })
      }
    }

    if (checked === RECONCILE_BATCH_SIZE) {
      console.warn('[Polar Reconcile] Batch limit reached; remaining purchases wait for next run')
    }

    return { skipped: false as const, checked, settled }
  },
})
