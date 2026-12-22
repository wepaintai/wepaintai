import { useEffect, useRef, useState } from 'react'
import { useConvexAuth } from 'convex/react'
import { AlertTriangle, Loader2, RefreshCw, Trash2, X } from 'lucide-react'
import { useAuthState } from '../lib/auth-client'
import {
  useSyncStatus,
  retrySync,
  discardAllPendingChanges,
  dismissDroppedNotice,
} from '../lib/syncStatus'
import { suppressUnloadGuard, resumeUnloadGuard } from '../lib/unsavedChanges'
import { OAUTH_REDIRECT_TIMEOUT_MS, startGoogleSignIn } from './GoogleSignInButton'

/**
 * Grace period before flagging the "Better Auth signed in but Convex not
 * authenticated" desync — token refresh after page load can legitimately take
 * a few seconds.
 */
const DESYNC_GRACE_MS = 8000

/**
 * Persistent, non-intrusive banner shown when changes stop saving: either a
 * mutation failed (reported via the syncStatus store) or the session JWT
 * expired, leaving Better Auth signed in while Convex is unauthenticated —
 * the state previously only visible in the dev-only AuthDebug box.
 *
 * Positioned below PresenceStrip (`top-12`) in a single vertical stack so
 * banners never overlap PresenceStrip or each other.
 */
export function SyncStatusBanner() {
  const sync = useSyncStatus()
  const { isLoaded, isSignedIn } = useAuthState()
  const { isAuthenticated, isLoading } = useConvexAuth()
  const [signingIn, setSigningIn] = useState(false)
  const [signInError, setSignInError] = useState<string | null>(null)
  const [confirmingDiscard, setConfirmingDiscard] = useState(false)
  const redirectTimeoutRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    return () => {
      window.clearTimeout(redirectTimeoutRef.current)
    }
  }, [])

  // Reset inline discard confirmation whenever there are no pending strokes left
  useEffect(() => {
    if (sync.pendingStrokeCount === 0) {
      setConfirmingDiscard(false)
    }
  }, [sync.pendingStrokeCount])

  // Detect the auth desync only after it has persisted past the grace period.
  const desyncCandidate = isLoaded && isSignedIn && !isLoading && !isAuthenticated
  const [desynced, setDesynced] = useState(false)
  useEffect(() => {
    if (!desyncCandidate) {
      setDesynced(false)
      return
    }
    const timer = setTimeout(() => setDesynced(true), DESYNC_GRACE_MS)
    return () => clearTimeout(timer)
  }, [desyncCandidate])

  // When Convex auth comes back (e.g. after re-sign-in), replay queued
  // strokes. Also retry when the error state appears while already
  // authenticated — the rehydrated queue flips status asynchronously, so the
  // auth edge alone can be consumed before the queue is visible.
  const wasAuthenticatedRef = useRef(isAuthenticated)
  useEffect(() => {
    const cameOnline = isAuthenticated && !wasAuthenticatedRef.current
    wasAuthenticatedRef.current = isAuthenticated
    if (isAuthenticated && sync.status === 'error' && (cameOnline || sync.pendingStrokeCount > 0)) {
      void retrySync()
    }
  }, [isAuthenticated, sync.status, sync.pendingStrokeCount])

  if (import.meta.env.VITE_AUTH_DISABLED === 'true') return null

  const visible = sync.status === 'error' || desynced
  const showDroppedNotice = sync.droppedForAccessCount > 0
  if (!visible && !showDroppedNotice) return null

  const isAuthIssue = desynced || sync.kind === 'auth'
  const detail = isAuthIssue
    ? 'Your session expired — sign in again to keep saving.'
    : sync.kind === 'network'
      ? 'Connection lost — your changes will retry once you reconnect.'
      : 'Something went wrong while saving.'

  const handleSignInAgain = async () => {
    setSigningIn(true)
    setSignInError(null)
    window.clearTimeout(redirectTimeoutRef.current)
    // Queued strokes are persisted to localStorage (write-through in
    // syncStatus) and replayed after the round-trip, so this intentional
    // full-page redirect loses nothing — don't show the "Leave site?" prompt.
    suppressUnloadGuard()
    // Safety net: if navigation is blocked or stalls, restore the unload guard
    // so it cannot leak suppressed for the rest of the session.
    redirectTimeoutRef.current = window.setTimeout(() => {
      setSigningIn(false)
      resumeUnloadGuard()
      setSignInError("Couldn't reach Google. Please try again.")
    }, OAUTH_REDIRECT_TIMEOUT_MS)
    try {
      // Round-trip through Google with an absolute same-origin URL (and hash
      // stripped) to mint a fresh Convex JWT, then land back on this painting.
      const result = await startGoogleSignIn(window.location.href)
      if (result.error) {
        window.clearTimeout(redirectTimeoutRef.current)
        setSigningIn(false)
        resumeUnloadGuard()
        setSignInError(result.error.message || 'Sign-in failed. Please try again.')
      }
      // On success the browser navigates away; the timeout above guards stalls.
    } catch {
      window.clearTimeout(redirectTimeoutRef.current)
      setSigningIn(false)
      resumeUnloadGuard()
      setSignInError('Sign-in failed. Please try again.')
    }
  }

  return (
    <div className="pointer-events-none fixed top-12 left-1/2 -translate-x-1/2 z-50 flex flex-col items-center gap-2 w-full max-w-2xl px-2">
      {visible && (
        <div
          role="alert"
          className="pointer-events-auto flex flex-wrap items-center gap-3 rounded-lg border border-amber-300 bg-amber-50/95 px-3 py-2 text-amber-900 shadow-lg backdrop-blur-sm max-w-full"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
          <div className="text-xs leading-snug">
            <span className="font-semibold">Changes aren&apos;t saving.</span>{' '}
            <span className="hidden sm:inline">{detail}</span>
            {sync.pendingStrokeCount > 0 && (
              <span>
                {' '}
                {sync.pendingStrokeCount} stroke{sync.pendingStrokeCount === 1 ? '' : 's'} waiting to sync.
              </span>
            )}
            {signInError && (
              <span className="block text-red-700 font-medium mt-0.5">{signInError}</span>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {isAuthIssue && (
              <button
                type="button"
                onClick={handleSignInAgain}
                disabled={signingIn}
                className="flex items-center gap-1 rounded bg-amber-600 px-2 py-1 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-60"
              >
                {signingIn && <Loader2 className="h-3 w-3 animate-spin" />}
                {/* Also offered when the session is fully expired (isSignedIn
                    false) — that state previously had no actionable CTA. */}
                {isSignedIn ? 'Sign in again' : 'Sign in'}
              </button>
            )}
            <button
              type="button"
              onClick={() => void retrySync()}
              disabled={sync.retrying}
              className="flex items-center gap-1 rounded border border-amber-400 px-2 py-1 text-xs font-medium hover:bg-amber-100 disabled:opacity-60"
            >
              {sync.retrying ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="h-3 w-3" />
              )}
              Retry
            </button>
            {sync.pendingStrokeCount > 0 &&
              (confirmingDiscard ? (
                <div className="flex items-center gap-1.5 rounded border border-red-300 bg-red-50 px-2 py-1 text-xs text-red-900">
                  <span>
                    Discard {sync.pendingStrokeCount} unsaved stroke
                    {sync.pendingStrokeCount === 1 ? '' : 's'}?
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmingDiscard(false)
                      discardAllPendingChanges()
                    }}
                    disabled={sync.retrying}
                    className="rounded bg-red-600 px-2 py-0.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-60"
                  >
                    Discard
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmingDiscard(false)}
                    className="rounded border border-red-300 px-2 py-0.5 text-xs font-medium text-red-800 hover:bg-red-100"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmingDiscard(true)}
                  disabled={sync.retrying}
                  className="flex items-center gap-1 rounded border border-amber-400 px-2 py-1 text-xs font-medium hover:bg-amber-100 disabled:opacity-60"
                >
                  <Trash2 className="h-3 w-3" />
                  Discard pending changes
                </button>
              ))}
          </div>
        </div>
      )}

      {showDroppedNotice && (
        <div
          role="status"
          className="pointer-events-auto flex items-center gap-3 rounded-lg border border-red-300 bg-red-50/95 px-3 py-2 text-red-900 shadow-lg backdrop-blur-sm max-w-full"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 text-red-600" aria-hidden="true" />
          <div className="text-xs leading-snug">
            <span className="font-semibold">
              {sync.droppedForAccessCount} stroke{sync.droppedForAccessCount === 1 ? '' : 's'} couldn&apos;t be saved.
            </span>{' '}
            Your edit link was revoked or replaced — ask the owner for a new collaborate link.
          </div>
          <button
            type="button"
            onClick={dismissDroppedNotice}
            className="shrink-0 rounded p-1 hover:bg-red-100"
            aria-label="Dismiss"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  )
}
