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

// Defer PostHog bundle (~210 kB) until after hydration / browser idle so it
// never blocks initial render or first paint.
const initAnalytics = () => {
  void import('posthog-js').then(({ default: posthog }) => {
    posthog.init('phc_8N6NYge8Eb6D0k8xJ1HRvNFSGGgbgUBONvnDGO3PIMQ', {
      api_host: 'https://us.i.posthog.com',
      person_profiles: 'identified_only',
      // Defense in depth: never record URL fragments, and strip any fragment or
      // edit= parameter from every URL-shaped event/person property.
      disable_capture_url_hashes: true,
      before_send: scrubAnalyticsEvent,
    })
  })
}

if (typeof window !== 'undefined') {
  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(initAnalytics, { timeout: 2000 })
  } else {
    setTimeout(initAnalytics, 1500)
  }
}
