import { startTransition } from 'react'
import { hydrateRoot } from 'react-dom/client'
import { StartClient } from '@tanstack/react-start/client'
import { consumeEditKeyFromWindowUrl } from './utils/guestKey'
import { scrubAnalyticsEvent } from './lib/analyticsPrivacy'

// Move any collaboration edit token (#edit=<token>) out of the address bar
// into sessionStorage BEFORE analytics start: PostHog reads window.location at
// init for $current_url / $session_entry_url / $initial_person_info.
consumeEditKeyFromWindowUrl()

startTransition(() => {
  hydrateRoot(document, <StartClient />)
})

const posthogKey = import.meta.env.VITE_POSTHOG_KEY

// Defer PostHog bundle (~210 kB) until after hydration / browser idle so it
// never blocks initial render or first paint. Only enabled in production when
// an explicit project key is configured.
const initAnalytics = () => {
  if (!import.meta.env.PROD || !posthogKey) return
  void import('posthog-js')
    .then(({ default: posthog }) => {
      posthog.init(posthogKey, {
        api_host: 'https://us.i.posthog.com',
        person_profiles: 'identified_only',
        persistence: 'memory',
        respect_dnt: true,
        autocapture: false,
        disable_session_recording: true,
        disable_surveys: true,
        disable_external_dependency_loading: true,
        // Avoid remote config/feature-flag requests to us-assets.i.posthog.com
        // (blocked by CSP connect-src) and 5-minute /flags polling.
        advanced_disable_flags: true,
        // Defense in depth: never record URL fragments, and strip any fragment or
        // edit= parameter from every URL-shaped event/person property.
        disable_capture_url_hashes: true,
        before_send: scrubAnalyticsEvent,
      })
    })
    .catch(() => {
      // Analytics are best-effort; swallow blocked/failed script loads
    })
}

if (typeof window !== 'undefined' && import.meta.env.PROD && Boolean(posthogKey)) {
  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(initAnalytics, { timeout: 2000 })
  } else {
    setTimeout(initAnalytics, 1500)
  }
}
