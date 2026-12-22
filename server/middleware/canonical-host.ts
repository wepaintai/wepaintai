import { defineMiddleware, getRequestHost, setResponseHeader } from 'nitro/h3'
import { parseHost } from '../../src/lib/authProxy'

/**
 * Baseline browser security headers for every response. The
 * Content-Security-Policy (with frame-ancestors 'none') needs a per-request
 * nonce, so it is sent with SSR HTML from the root route's `headers` instead
 * (src/routes/__root.tsx). Browsers ignore HSTS on plain-http localhost.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
}

const CANONICAL_REDIRECT_HOSTS = new Set(['wepaint.ai', 'www.wepaint.ai'])

/**
 * h3 merges headers set on the event only into 2xx Responses, so non-2xx
 * Responses (404 pages, 308 canonical redirects, auth redirects, 413s,
 * upstream auth errors) get the headers added here directly. Proxied `fetch`
 * Responses have immutable headers and are re-wrapped.
 */
export function withSecurityHeaders(response: Response): Response {
  const missing = Object.entries(SECURITY_HEADERS).filter(
    ([name]) => !response.headers.has(name),
  )
  if (missing.length === 0) return response
  try {
    for (const [name, value] of missing) response.headers.set(name, value)
    return response
  } catch {
    const headers = new Headers(response.headers)
    for (const [name, value] of missing) headers.set(name, value)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}

/**
 * 1. Redirect the apex / www domains to the canonical app host using 308
 *    (preserving HTTP method/body) with all baseline security headers attached.
 *    Uses the request Host header (never arbitrary client X-Forwarded-Host),
 *    normalized with `parseHost()`.
 * 2. Attach the security headers above to all responses.
 */
export default defineMiddleware(async (event, next) => {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    setResponseHeader(event, name, value)
  }

  const rawHost = getRequestHost(event, { xForwardedHost: false })
  const parsedHost = parseHost(rawHost)
  if (parsedHost && CANONICAL_REDIRECT_HOSTS.has(parsedHost.hostname)) {
    const url = new URL(event.req.url)
    return withSecurityHeaders(
      new Response(null, {
        status: 308,
        headers: {
          Location: `https://app.wepaint.ai${url.pathname}${url.search}`,
        },
      }),
    )
  }

  const result = await next()
  return result instanceof Response ? withSecurityHeaders(result) : result
})
