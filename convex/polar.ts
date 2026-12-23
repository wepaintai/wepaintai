import { ConvexError } from 'convex/values'
import { action, query } from './_generated/server'
import { api, internal } from './_generated/api'
import { getPublicTokenPackages, getTokenPackage, tokenPackageKeyValidator } from './polarPackages'
import { fetchWithTimeout, sanitizeErrorMessage } from './replicate'

const POLAR_FETCH_TIMEOUT_MS = 10_000

interface PolarCheckoutResponse {
  id: string
  checkout_url?: string
  url?: string
  amount: number
  discount_amount?: number | null
  net_amount?: number | null
  tax_amount?: number | null
  total_amount?: number | null
  tax_behavior?: string | null
  currency: string
  product_id: string | null
  external_customer_id: string | null
}

function isValidCheckoutNetAmount(
  expectedAmount: number,
  data: Pick<PolarCheckoutResponse, 'net_amount' | 'tax_amount' | 'total_amount' | 'tax_behavior'>
): boolean {
  if (data.net_amount == null) return true
  if (
    data.tax_behavior === 'inclusive' &&
    typeof data.tax_amount === 'number' &&
    Number.isFinite(data.tax_amount) &&
    data.tax_amount >= 0
  ) {
    if (data.net_amount + data.tax_amount !== expectedAmount) return false
    if (data.total_amount != null && data.total_amount !== expectedAmount) return false
    return true
  }
  return data.net_amount === expectedAmount
}

interface CheckoutResult {
  checkoutUrl: string
  checkoutId: string
}

export const createCheckout = action({
  args: {
    packageKey: tokenPackageKeyValidator,
  },
  handler: async (ctx, args): Promise<CheckoutResult> => {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) {
      throw new ConvexError('Not authenticated')
    }

    const user = await ctx.runQuery(api.auth.getCurrentUser)
    if (!user) {
      throw new ConvexError('User not found')
    }

    const rateLimit = await ctx.runQuery(internal.polarWebhook.checkCheckoutRateLimit, {
      userId: user._id,
    })
    if (!rateLimit.allowed) {
      throw new ConvexError('Too many checkout attempts. Please try again later.')
    }

    const tokenPackage = getTokenPackage(args.packageKey)
    const polarApiKey = process.env.POLAR_API_KEY
    if (!polarApiKey) {
      throw new ConvexError('Polar API key not configured')
    }

    const appUrl = (process.env.APP_URL || process.env.SITE_URL)?.replace(/\/+$/, '')
    if (!appUrl) {
      throw new ConvexError('APP_URL or SITE_URL not configured')
    }

    const polarApiBaseUrl = (
      process.env.POLAR_API_BASE_URL || 'https://sandbox-api.polar.sh'
    ).replace(/\/+$/, '')
    const externalCustomerId = String(user._id)

    try {
      const response = await fetchWithTimeout(
        `${polarApiBaseUrl}/v1/checkouts`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${polarApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            products: [tokenPackage.productId],
            external_customer_id: externalCustomerId,
            customer_email: user.email,
            allow_discount_codes: false,
            success_url: `${appUrl}?purchase=success&checkout_id={CHECKOUT_ID}`,
            return_url: `${appUrl}?purchase=cancelled`,
          }),
        },
        POLAR_FETCH_TIMEOUT_MS
      )

      if (!response.ok) {
        console.error('Polar checkout creation failed', {
          status: response.status,
        })
        throw new Error('Failed to create checkout session')
      }

      const data: PolarCheckoutResponse = await response.json()
      const checkoutUrl = data.checkout_url || data.url || ''
      let hasHttpsCheckoutUrl = false
      try {
        hasHttpsCheckoutUrl = new URL(checkoutUrl).protocol === 'https:'
      } catch {
        hasHttpsCheckoutUrl = false
      }

      if (
        !data.id?.trim() ||
        !hasHttpsCheckoutUrl ||
        data.product_id !== tokenPackage.productId ||
        data.amount !== tokenPackage.amount ||
        (data.discount_amount != null && data.discount_amount !== 0) ||
        !isValidCheckoutNetAmount(tokenPackage.amount, data) ||
        typeof data.currency !== 'string' ||
        data.currency.toLowerCase() !== tokenPackage.currency ||
        data.external_customer_id !== externalCustomerId
      ) {
        throw new Error('Polar returned an invalid checkout')
      }

      await ctx.runMutation(internal.polarWebhook.createPendingPurchase, {
        userId: user._id,
        checkoutId: data.id,
        packageKey: args.packageKey,
      })

      return {
        checkoutUrl,
        checkoutId: data.id,
      }
    } catch (error) {
      if (error instanceof ConvexError) {
        throw error
      }
      console.error('Error creating Polar checkout:', sanitizeErrorMessage(error))
      throw new ConvexError('Failed to create checkout session')
    }
  },
})

export const getTokenPackages = query({
  args: {},
  handler: () => getPublicTokenPackages(),
})
