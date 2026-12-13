import React from 'react'
import { usePage } from '@inertiajs/react'
import { GoogleSignInButton } from '../components/GoogleSignInButton'
import type { InertiaSharedProps } from '../lib/types'

interface LoginProps {
  redirect?: string | null
  error?: string | null
}

const ERROR_MESSAGES: Record<string, string> = {
  access_denied: 'Sign-in was cancelled. You can try again whenever you’re ready.',
  oauth_failed: 'Could not complete Google sign-in. Please try again.',
}

export default function Login({ redirect, error }: LoginProps) {
  const { props } = usePage<InertiaSharedProps>()
  const statusMessage = props.status ?? null
  const errorMessage = error ? ERROR_MESSAGES[error] ?? error : null

  const callbackURL = React.useMemo(() => {
    if (!redirect || typeof window === 'undefined') return '/'
    try {
      const url = new URL(redirect, window.location.origin)
      return url.origin === window.location.origin
        ? url.pathname + url.search + url.hash
        : '/'
    } catch {
      return '/'
    }
  }, [redirect])

  return (
    <div className="min-h-screen flex items-center justify-center bg-neutral-950 py-12 px-4 sm:px-6 lg:px-8">
      <div className="w-full max-w-md bg-black/90 backdrop-blur-md border border-white/20 rounded-lg shadow-xl p-8">
        <h1 className="text-2xl font-bold text-white mb-2 text-center">
          Sign in to wePaintAI
        </h1>
        <p className="text-white/60 text-sm text-center mb-2">
          Sign in with your Google account to save your work and use AI features.
        </p>
        <p className="text-white/70 text-xs text-center mb-6">
          New here? Signing in with Google creates your account automatically.
        </p>
        {(errorMessage || statusMessage) && (
          <div
            role="alert"
            className="mb-4 rounded-md border border-amber-400/40 bg-amber-500/15 px-3 py-2 text-xs text-amber-200 text-center"
          >
            {errorMessage ?? statusMessage}
          </div>
        )}
        <GoogleSignInButton callbackURL={callbackURL} />
      </div>
    </div>
  )
}
