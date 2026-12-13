import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Loader2, RefreshCw, Trash2, X } from 'lucide-react'
import { subscribeRealtimeStatus } from '../lib/api'
import { useAuthState, signInWithGoogle } from '../lib/auth'
import {
  useSyncStatus,
  retrySync,
  discardAllPendingChanges,
  dismissDroppedNotice,
} from '../lib/syncStatus'
import { suppressUnloadGuard, resumeUnloadGuard } from '../lib/unsavedChanges'

/**
 * Persistent, non-intrusive banner shown when changes stop saving due to an
 * auth failure, offline network, or server error.
 */
export function SyncStatusBanner() {
  const sync = useSyncStatus()
  const { isSignedIn, isAuthenticated, isAuthDisabled } = useAuthState()
  const [signingIn, setSigningIn] = useState(false)

  // Replay queued strokes when authentication comes back or when an error
  // state appears while authenticated with pending strokes.
  const wasAuthenticatedRef = useRef(isAuthenticated)
  useEffect(() => {
    const cameOnline = isAuthenticated && !wasAuthenticatedRef.current
    wasAuthenticatedRef.current = isAuthenticated
    if (isAuthenticated && sync.status === 'error' && (cameOnline || sync.pendingStrokeCount > 0)) {
      if (typeof navigator === 'undefined' || navigator.onLine) {
        void retrySync()
      }
    }
  }, [isAuthenticated, sync.status, sync.pendingStrokeCount])

  // Replay queued strokes when browser or realtime connectivity returns (works
  // for both signed-in users and guests).
  useEffect(() => {
    if (typeof window === 'undefined') return
    const triggerReconnectRetry = () => {
      if (sync.status === 'error' && sync.kind !== 'auth') {
        void retrySync()
      }
    }
    window.addEventListener('online', triggerReconnectRetry)
    const unsubRealtime = subscribeRealtimeStatus((connected) => {
      if (connected) triggerReconnectRetry()
    })
    return () => {
      window.removeEventListener('online', triggerReconnectRetry)
      unsubRealtime()
    }
  }, [sync.status, sync.kind])

  if (isAuthDisabled) return null

  const droppedNotice = sync.droppedForAccessCount > 0 && (
    <div
      role="status"
      className="absolute top-14 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 rounded-lg border border-red-300 bg-red-50/95 px-3 py-2 text-red-900 shadow-lg backdrop-blur-sm max-w-[calc(100%-1rem)]"
    >
      <AlertTriangle className="h-4 w-4 shrink-0 text-red-600" />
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
  )

  if (sync.status !== 'error') return droppedNotice || null

  const isAuthIssue = sync.kind === 'auth'
  const detail = isAuthIssue
    ? 'Your session expired — sign in again to keep saving.'
    : sync.kind === 'network'
      ? 'Connection lost — your changes will retry once you reconnect.'
      : 'Something went wrong while saving.'

  const handleSignInAgain = () => {
    setSigningIn(true)
    suppressUnloadGuard()
    try {
      signInWithGoogle(window.location.pathname + window.location.search)
    } catch {
      setSigningIn(false)
      resumeUnloadGuard()
    }
  }

  return (
    <>
      {droppedNotice}
      <div
        role="alert"
        className="absolute top-2 left-1/2 -translate-x-1/2 z-50 flex items-center gap-3 rounded-lg border border-amber-300 bg-amber-50/95 px-3 py-2 text-amber-900 shadow-lg backdrop-blur-sm max-w-[calc(100%-1rem)]"
      >
        <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
        <div className="text-xs leading-snug">
          <span className="font-semibold">Changes aren&apos;t saving.</span>{' '}
          <span className="hidden sm:inline">{detail}</span>
          {sync.pendingStrokeCount > 0 && (
            <span>
              {' '}
              {sync.pendingStrokeCount} stroke{sync.pendingStrokeCount === 1 ? '' : 's'} waiting to sync.
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {isAuthIssue && (
            <button
              type="button"
              onClick={handleSignInAgain}
              disabled={signingIn}
              className="flex items-center gap-1 rounded bg-amber-600 px-2 py-1 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-60"
            >
              {signingIn && <Loader2 className="h-3 w-3 animate-spin" />}
              {isSignedIn ? 'Sign in again' : 'Sign in'}
            </button>
          )}
          <button
            type="button"
            onClick={() => void retrySync()}
            disabled={sync.retrying}
            className="flex items-center gap-1 rounded border border-amber-400 px-2 py-1 text-xs font-medium hover:bg-amber-100 disabled:opacity-60"
          >
            {sync.retrying ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
            Retry
          </button>
          {sync.pendingStrokeCount > 0 && (
            <button
              type="button"
              onClick={() => {
                if (
                  window.confirm(
                    `Discard ${sync.pendingStrokeCount} unsaved stroke${sync.pendingStrokeCount === 1 ? '' : 's'}? This can't be undone.`,
                  )
                ) {
                  discardAllPendingChanges()
                }
              }}
              disabled={sync.retrying}
              className="flex items-center gap-1 rounded border border-amber-400 px-2 py-1 text-xs font-medium hover:bg-amber-100 disabled:opacity-60"
            >
              <Trash2 className="h-3 w-3" />
              Discard pending changes
            </button>
          )}
        </div>
      </div>
    </>
  )
}
