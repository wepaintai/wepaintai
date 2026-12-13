import { usePage } from '@inertiajs/react'
import { apiFetch } from './api'
import type { AppUser, InertiaSharedProps } from './types'

export interface AuthState {
  user: AppUser | null
  userId: string | null
  isAuthenticated: boolean
  isSignedIn: boolean
  isLoaded: boolean
  isLoading: boolean
  isAuthDisabled: boolean
}

export function useAuthState(): AuthState {
  const { props } = usePage<InertiaSharedProps>()
  const auth = props.auth
  const user = auth?.user ?? null
  const isAuthenticated = Boolean(user)

  return {
    user,
    userId: user?._id ?? null,
    isAuthenticated,
    isSignedIn: isAuthenticated,
    isLoaded: true,
    isLoading: false,
    isAuthDisabled: Boolean(auth?.authDisabled),
  }
}

export function signInWithGoogle(callbackURL = '/'): void {
  let path = '/'
  try {
    if (callbackURL.startsWith('http://') || callbackURL.startsWith('https://')) {
      const parsed = new URL(callbackURL)
      path = parsed.pathname + parsed.search + parsed.hash
    } else if (callbackURL.startsWith('/') && !callbackURL.startsWith('//')) {
      path = callbackURL
    }
  } catch {
    path = '/'
  }
  window.location.href = `/auth/google/redirect?redirect=${encodeURIComponent(path)}`
}

export async function signOut(): Promise<void> {
  try {
    await apiFetch('/logout', { method: 'POST' })
  } finally {
    window.location.href = '/'
  }
}
