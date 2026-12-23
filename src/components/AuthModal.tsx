import React, { useState } from 'react'
import { X, User, Loader2 } from 'lucide-react'
import { GoogleSignInButton, buildSafeCallbackURL } from './GoogleSignInButton'
import { Modal } from './Modal'
import { authClient, useAuthState } from '../lib/auth-client'
import { clearCurrentGuestSession } from '../utils/guestKey'

interface AuthModalProps {
  isOpen: boolean
  onClose: () => void
}

export function AuthModal({ isOpen, onClose }: AuthModalProps) {
  const { isSignedIn, user } = useAuthState()
  const [isSigningOut, setIsSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState<string | null>(null)

  const handleSignOut = async () => {
    if (isSigningOut) return
    setIsSigningOut(true)
    setSignOutError(null)
    try {
      const result = await authClient.signOut()
      if (result && typeof result === 'object' && 'error' in result && result.error) {
        const message =
          typeof (result.error as { message?: unknown }).message === 'string'
            ? (result.error as { message: string }).message
            : 'Failed to sign out. Please try again.'
        setSignOutError(message)
        return
      }
      onClose()
      // Land on a fresh canvas: the current session may be private and
      // inaccessible once signed out, so drop any reference to it and do a
      // full navigation so all auth-dependent state is cleared
      clearCurrentGuestSession()
      const url = new URL(window.location.href)
      url.searchParams.delete('session')
      url.hash = ''
      window.location.href = url.toString()
    } catch (err) {
      if (import.meta.env.DEV) {
        console.error('[AuthModal] Sign out error:', err)
      }
      setSignOutError('Failed to sign out. Please try again.')
    } finally {
      setIsSigningOut(false)
    }
  }

  const safeCallbackURL = buildSafeCallbackURL(
    typeof window !== 'undefined' ? window.location.href : '/',
  )

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      dismissible={!isSigningOut}
      titleId="auth-modal-title"
      zIndexClassName="z-[100]"
      panelClassName="bg-black/90 backdrop-blur-md border border-white/20 rounded-lg shadow-xl w-full max-w-md"
    >
      {/* Header */}
      <div className="flex items-center justify-between p-4 border-b border-white/20">
        <h2
          id="auth-modal-title"
          className="text-lg font-semibold text-white flex items-center gap-2"
        >
          <User className="w-5 h-5" aria-hidden="true" />
          {isSignedIn ? 'Account' : 'Sign In'}
        </h2>
        <button
          type="button"
          onClick={onClose}
          disabled={isSigningOut}
          className="p-1 hover:bg-white/20 rounded transition-colors disabled:opacity-50"
          aria-label="Close modal"
        >
          <X className="w-5 h-5 text-white/60" />
        </button>
      </div>

      {/* Content */}
      <div className="p-4">
        {isSignedIn ? (
          // Signed in state
          <div className="space-y-4">
            <div className="text-center">
              <div className="flex justify-center mb-3">
                <div className="w-16 h-16 rounded-full bg-blue-500 flex items-center justify-center text-white text-2xl font-semibold">
                  {(user?.name || user?.email || 'U').charAt(0).toUpperCase()}
                </div>
              </div>
              <h3 className="text-white font-medium">{user?.name || 'User'}</h3>
              <p className="text-white/60 text-sm">{user?.email}</p>
            </div>

            {signOutError && (
              <p
                role="alert"
                className="text-sm text-red-400 text-center bg-red-500/15 border border-red-500/30 rounded px-3 py-2"
              >
                {signOutError}
              </p>
            )}

            <button
              type="button"
              onClick={handleSignOut}
              disabled={isSigningOut}
              className="w-full bg-red-500 hover:bg-red-600 disabled:opacity-60 disabled:cursor-not-allowed text-white py-2 px-4 rounded transition-colors flex items-center justify-center gap-2"
            >
              {isSigningOut && <Loader2 className="w-4 h-4 animate-spin" />}
              {isSigningOut ? 'Signing Out…' : 'Sign Out'}
            </button>
          </div>
        ) : (
          <div className="py-2">
            <p className="text-white/60 text-sm text-center mb-2">
              Sign in with your Google account to save your work and use AI
              features.
            </p>
            <p className="text-white/70 text-xs text-center mb-4">
              New here? Signing in with Google creates your account
              automatically.
            </p>
            <GoogleSignInButton callbackURL={safeCallbackURL} />
          </div>
        )}
      </div>
    </Modal>
  )
}
