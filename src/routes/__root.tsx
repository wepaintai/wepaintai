import {
  HeadContent,
  Outlet,
  Scripts,
  createRootRoute,
} from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import type { ReactNode } from 'react'
import { ConvexClientProvider } from '../lib/convex'
import appCss from '../styles/app.css?url'
import { getToken } from '../lib/auth-server'
import { buildContentSecurityPolicy } from '../lib/securityHeaders'

const SSR_AUTH_TIMEOUT_MS = 3_000
const BETTER_AUTH_SESSION_COOKIE =
  /(?:^|;\s*)(?:__Secure-|__Host-)?better-auth\.(?:session_token|convex_jwt)=/

function readServerEnv(
  viteValue: string | undefined,
  envKey: string,
): string | undefined {
  if (viteValue) return viteValue
  if (typeof process !== 'undefined' && process.env) {
    return process.env[envKey]
  }
  return undefined
}

function deriveConvexSiteUrl(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    const parsed = new URL(url)
    if (parsed.hostname.endsWith('.convex.cloud')) {
      parsed.hostname = `${parsed.hostname.slice(0, -'.convex.cloud'.length)}.convex.site`
      return parsed.origin
    }
  } catch {
    // Ignore malformed URL
  }
  return undefined
}

function NotFoundComponent() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-50 p-4">
      <div className="text-center">
        <h1 className="text-6xl font-bold text-gray-900 mb-4">404</h1>
        <h2 className="text-2xl font-semibold text-gray-700 mb-4">Page Not Found</h2>
        <p className="text-gray-600 mb-8">
          The page you&apos;re looking for doesn&apos;t exist.
        </p>
        <a
          href="/"
          className="inline-flex items-center px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
        >
          Go back to painting
        </a>
      </div>
    </div>
  )
}

// Server function to get the Convex JWT for the current Better Auth session.
// Skips the upstream call when auth is disabled or no Better Auth cookie is
// present, and bounds it with a 3s timeout so transient Convex restarts (e.g.
// nightly backups) degrade to unauthenticated SSR rather than a 500 outage.
const getAuth = createServerFn({ method: 'GET' }).handler(async () => {
  if (readServerEnv(import.meta.env.VITE_AUTH_DISABLED, 'VITE_AUTH_DISABLED') === 'true') {
    return { token: null }
  }

  try {
    const { getRequestHeaders } = await import('@tanstack/react-start/server')
    const headers = new Headers(getRequestHeaders())
    const cookieHeader = headers.get('cookie') ?? ''
    if (!BETTER_AUTH_SESSION_COOKIE.test(cookieHeader)) {
      return { token: null }
    }
  } catch {
    // Fall through if request headers are unavailable outside a request context
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const tokenPromise = getToken()
    // Avoid unhandled rejection if getToken rejects after the timeout wins
    tokenPromise.catch(() => {})
    const token = await Promise.race([
      tokenPromise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), SSR_AUTH_TIMEOUT_MS)
      }),
    ])
    return { token: token ?? null }
  } catch {
    return { token: null }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
})

export const Route = createRootRoute({
  head: () => ({
    meta: [
      {
        charSet: 'utf-8',
      },
      {
        name: 'viewport',
        content: 'width=device-width, initial-scale=1',
      },
      {
        title: 'wePaintAI - AI-Powered Painting App',
      },
    ],
    links: [
      {
        rel: 'stylesheet',
        href: appCss,
      },
    ],
  }),
  // Sent with every SSR HTML response, including the 404 page. `ssr.nonce` is
  // generated per request in router.tsx (absent in `vite dev`).
  headers: ({ ssr }): Record<string, string> | undefined => {
    if (!ssr?.nonce) return undefined
    const convexUrl = readServerEnv(import.meta.env.VITE_CONVEX_URL, 'VITE_CONVEX_URL')
    const convexSiteUrl =
      readServerEnv(import.meta.env.VITE_CONVEX_SITE_URL, 'VITE_CONVEX_SITE_URL') ??
      deriveConvexSiteUrl(convexUrl)
    const includePostHog = Boolean(
      readServerEnv(import.meta.env.VITE_POSTHOG_KEY, 'VITE_POSTHOG_KEY'),
    )
    return {
      'Content-Security-Policy': buildContentSecurityPolicy({
        nonce: ssr.nonce,
        backendOrigins: [convexUrl, convexSiteUrl],
        includePostHog,
      }),
    }
  },
  beforeLoad: async () => {
    const auth = await getAuth()
    return auth
  },
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
})

function RootComponent() {
  const { token } = Route.useRouteContext()
  return (
    <ConvexClientProvider initialToken={token}>
      <RootDocument>
        <Outlet />
      </RootDocument>
    </ConvexClientProvider>
  )
}

function RootDocument({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  )
}
