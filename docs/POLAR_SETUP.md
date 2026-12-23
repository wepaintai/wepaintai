# Polar Integration Setup Guide

## Prerequisites

- A Polar account (https://polar.sh for production, https://sandbox.polar.sh for testing)
- A Polar organization created
- Access to your Convex dashboard

## Step 1: Create a Product in Polar

1. Log in to your Polar dashboard
2. Navigate to Products
3. Create two products:

   **Product 1:**
   - Name: "50 Token Pack"
   - Price: $4.99
   - Type: One-time purchase
   - Description: "50 tokens for AI image generation"

   **Product 2:**
   - Name: "125 Token Pack"
   - Price: $9.99
   - Type: One-time purchase
   - Description: "125 tokens for AI image generation"

## Step 2: Set Up Webhook

1. In Polar dashboard, go to Settings → Webhooks
2. Create a new webhook:
   - URL: `https://site.wepaint.ai/webhooks/polar`
   - Events: Select `checkout.created`, `checkout.updated`, `checkout.expired`,
     `order.paid`, and `order.refunded`
3. Copy the webhook secret that Polar provides

## Step 3: Configure Environment Variables

### In the Convex Deployment Environment:

Open the self-hosted Convex dashboard (`http://127.0.0.1:6791` via SSH tunnel; see `selfhost/README.md`) → Settings → Environment Variables, or set them via CLI (`corepack pnpm exec convex env --env-file selfhost/.env.convex set KEY value`):

1. Add the following variables:
   - `POLAR_API_KEY`: Your Polar API key (from Polar dashboard → Settings → API).
     The key must be allowed to create checkouts and to read checkouts
     (reconciliation and `order.paid` call `GET /v1/checkouts/{id}`).
   - `POLAR_WEBHOOK_SECRET`: The webhook secret from Step 2
   - `POLAR_PRODUCT_ID_50`: Product ID for the $4.99 / 50-token product
   - `POLAR_PRODUCT_ID_125`: Product ID for the $9.99 / 125-token product
   - `POLAR_API_BASE_URL`: (Optional) API base URL
     - For sandbox (default): Leave empty or set to `https://sandbox-api.polar.sh`
     - For production: Set to `https://api.polar.sh`
   - `SITE_URL`: The application origin used for checkout success and return URLs

Product IDs and the Polar API key belong only in the Convex deployment
environment. Do not use `VITE_` variables for them. The server maps the public
package keys `50_tokens` and `125_tokens` to those product IDs and to fixed
grants of 50 and 125 tokens, expected prices of 499 and 999 cents, and `usd`.
The corresponding Polar products must use those exact one-time prices and
currency. Discount codes are disabled for these checkout sessions.

## Step 4: Deploy

1. Deploy your Convex functions to self-hosted production:

   ```bash
   corepack pnpm deploy:convex
   ```

2. (One-time migration for pre-token legacy accounts, if needed):
   ```bash
   corepack pnpm exec convex run --env-file selfhost/.env.convex \
     migrations/addInitialTokensToUsers:addInitialTokensToUsers
   ```

## Testing

1. Create a test account in your app
2. Check that you have 10 initial tokens
3. Try to generate an AI image (costs 1 token)
4. Click "Buy more" to purchase tokens
5. Complete the Polar checkout
6. Verify tokens are credited to your account

## Webhook Security

The webhook handler uses Polar SDK's supported event verifier before running any
purchase logic:

- `POLAR_WEBHOOK_SECRET` is required in every Convex deployment. If it is
  missing or blank, all deliveries fail closed with `401 Unauthorized`.
- Set the exact value issued by Polar for that webhook endpoint. Do not add or
  remove a prefix and do not base64-decode it.
- Sandbox and production webhook endpoints have separate secrets; configure the
  matching value in each Convex deployment.
- Signature and timestamp verification follows Standard Webhooks with a
  five-minute timestamp tolerance. Expired, future-dated, missing-header, and
  invalid-signature deliveries return a generic 401 before business logic.
- Signed events that do not match Polar's event schema return a generic 400.
  Transient processing failures return 5xx so Polar can retry the delivery.
- A validly signed event is never answered with a 4xx for business reasons
  (unknown checkout, product/amount/currency/customer mismatch). It returns 200
  and logs a `[POLAR-ALERT]` line with only the checkout id and reason, because
  redelivering the same event cannot succeed. Search Convex logs for
  `[POLAR-ALERT]` to find purchases that need manual attention.
- Do not log webhook secrets, signatures, authorization/request headers, or
  event payloads while troubleshooting.

## Settlement and Reconciliation

- Tokens are credited only for a `succeeded` checkout whose product, amount,
  currency, and `external_customer_id` match the stored purchase. Crediting is
  idempotent per checkout id, so duplicate or concurrent deliveries credit once.
- `failed` is not terminal: a validated `succeeded` checkout still completes a
  `failed` purchase (for example after a retried payment, or out-of-order
  delivery). `completed` is terminal: a later `failed` or `expired` is ignored.
- `checkout.expired` (and `checkout.updated` with status `expired`) moves a
  `pending` purchase to `failed` with `failureReason: checkout_expired`.
- `order.paid` is an extra fulfilment trigger. The handler re-fetches the
  checkout from `GET /v1/checkouts/{id}` and runs the same validated completion;
  order amounts are never trusted directly. If Polar cannot be reached the
  webhook answers 503 so Polar redelivers.
- A cron (`reconcile pending polar purchases`, every 15 minutes) re-checks up to
  25 purchases that have been `pending` for more than 30 minutes, oldest first:
  `succeeded` completes, `failed`/`expired` mark the purchase failed, and other
  states stay pending. A succeeded checkout that fails validation is marked
  failed (`validation_rejected`) with an alert. Purchases that still cannot be
  settled after 24 hours are marked failed (`reconcile_timeout`) with an alert
  so they stop blocking the queue. A 401/403 from Polar stops the batch. If
  `POLAR_API_KEY` is unset the job logs a warning and does nothing.

## Troubleshooting

### Webhook not receiving events

- Check the webhook URL is correct: `https://site.wepaint.ai/webhooks/polar`
- Verify the webhook is active in Polar dashboard
- Check Convex logs for any errors

### Tokens not credited after purchase

- Check Convex logs for webhook errors
- Verify the `POLAR_WEBHOOK_SECRET` is set correctly
- Verify the completed checkout product, amount, and currency match the selected package
- Verify Polar preserved the checkout `external_customer_id` set by the server

### Signature verification failing

- Make sure you copied the webhook secret correctly (no extra spaces)
- The secret should be set in Convex environment variables, not in `.env.local`
- Check that the webhook signature header name matches what Polar sends

## Sandbox Testing Setup

For development and testing, you can use Polar's sandbox environment:

### Step 1: Create Sandbox Account

1. Go to https://sandbox.polar.sh/start
2. Create a new account (separate from production)
3. Create a new organization for testing

### Step 2: Create Test Products

1. In sandbox dashboard, create the same product structure:

   **Product 1:**
   - Name: "50 Token Pack"
   - Price: $4.99
   - Type: One-time purchase

   **Product 2:**
   - Name: "125 Token Pack"
   - Price: $9.99
   - Type: One-time purchase

### Step 3: Configure Sandbox Environment

1. In Convex Dashboard, set these environment variables for your development deployment:
   - `POLAR_API_KEY`: Your sandbox API key
   - `POLAR_WEBHOOK_SECRET`: Your sandbox webhook secret
   - `POLAR_PRODUCT_ID_50`: Your sandbox 50-token product ID
   - `POLAR_PRODUCT_ID_125`: Your sandbox 125-token product ID
   - `POLAR_API_BASE_URL`: `https://sandbox-api.polar.sh`
   - `SITE_URL`: Your local or development application origin

### Step 4: Test Payments

- Use Stripe test card: `4242 4242 4242 4242`
- Any future expiration date
- Any CVC code
- Subscriptions in sandbox are automatically canceled after 90 days

### Switching Between Environments

To switch between sandbox and production:

1. Update the Convex environment variables
2. Ensure you're using the correct API keys and webhook secrets
3. The `POLAR_API_BASE_URL` determines which environment is used
