import { Suspense, lazy, useEffect } from 'react'
import { usePage } from '@inertiajs/react'
import { PaintingView } from '../components/PaintingView'
import { configureRealtime } from '../lib/api'
import { scrubAnalyticsEvent } from '../lib/analyticsPrivacy'
import type { InertiaSharedProps } from '../lib/types'

const AuthDebug = import.meta.env.DEV
  ? lazy(() => import('../components/AuthDebug').then((m) => ({ default: m.AuthDebug })))
  : null

let posthogBooted = false

export default function Painting() {
  const { props } = usePage<InertiaSharedProps>()
  const { runtime, auth } = props

  useEffect(() => {
    if (runtime?.reverbKey) {
      configureRealtime({
        key: runtime.reverbKey,
        host: runtime.reverbHost,
        port: runtime.reverbPort,
        scheme: runtime.reverbScheme,
      })
    }
  }, [runtime?.reverbKey, runtime?.reverbHost, runtime?.reverbPort, runtime?.reverbScheme])

  useEffect(() => {
    if (posthogBooted || !runtime?.posthogKey || typeof window === 'undefined') return
    posthogBooted = true
    const init = () => {
      void import('posthog-js').then(({ default: posthog }) => {
        posthog.init(runtime.posthogKey!, {
          api_host: runtime.posthogHost || 'https://us.i.posthog.com',
          disable_capture_url_hashes: true,
          before_send: (event) => (event ? scrubAnalyticsEvent(event) : event),
        })
      })
    }
    if ('requestIdleCallback' in window) {
      window.requestIdleCallback(init)
    } else {
      setTimeout(init, 500)
    }
  }, [runtime?.posthogKey, runtime?.posthogHost])

  return (
    <>
      <PaintingView />
      {AuthDebug && !auth?.authDisabled && (
        <Suspense fallback={null}>
          <AuthDebug />
        </Suspense>
      )}
    </>
  )
}
