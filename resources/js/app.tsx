import '../css/app.css'
import { createInertiaApp, router } from '@inertiajs/react'
import { consumeEditKeyFromWindowUrl } from './utils/guestKey'

// Extract any #edit=<token> capability from the URL fragment into sessionStorage
// before React/Inertia mounts or analytics loads so the secret never enters
// browser history or telemetry.
if (typeof window !== 'undefined') {
  consumeEditKeyFromWindowUrl()
}

void createInertiaApp({
  serverHead: true,
  progress: {
    color: '#3b82f6',
  },
})

if (import.meta.env.DEV && typeof document !== 'undefined') {
  document.addEventListener('laravel:restarted', (event) => {
    event.preventDefault()
    router.reload()
  })
}
