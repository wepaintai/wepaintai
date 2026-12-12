import { useEffect, useState } from 'react'
import { useConvexAuth, useQuery } from 'convex/react'
import { api } from '../../convex/_generated/api'
import type { Id } from '../../convex/_generated/dataModel'
import { getEditKey, getGuestKey } from '../utils/guestKey'

const STORAGE_KEY = 'wepaint_checkout_return_v1'
const MAX_AGE_MS = 24 * 60 * 60 * 1000

// One checkout per tab. Never copy the current URL or any capabilities.
export function rememberCheckout(
  sessionId: Id<'paintingSessions'> | null,
  checkoutId: string,
  userId: string | null
) {
  try {
    // A cancellation has no checkout ID. Never reuse a previous pointer.
    if (!sessionId || !userId) {
      window.sessionStorage.removeItem(STORAGE_KEY)
      return
    }
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ sessionId, checkoutId, userId, savedAt: Date.now() })
    )
  } catch {
    // Storage may be disabled. Checkout still works and the library remains available.
  }
}

function readCheckoutReturn() {
  if (typeof window === 'undefined') return null
  const params = new URLSearchParams(window.location.search)
  const result = params.get('purchase')
  if (params.has('session') || (result !== 'success' && result !== 'cancelled')) return null
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const record: Record<string, unknown> = JSON.parse(raw)
    // Polar includes checkout_id on success only. Cancellation returns to
    // the single most recent checkout in this tab.
    const checkoutId = params.get('checkout_id')
    if (
      typeof record?.sessionId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(record.sessionId) ||
      typeof record.userId !== 'string' ||
      typeof record.checkoutId !== 'string' ||
      !record.checkoutId ||
      ((result === 'success' || checkoutId !== null) && record.checkoutId !== checkoutId) ||
      typeof record.savedAt !== 'number' ||
      record.savedAt > Date.now() ||
      Date.now() - record.savedAt > MAX_AGE_MS
    ) {
      return null
    }
    return { sessionId: record.sessionId, userId: record.userId }
  } catch {
    return null
  }
}

// undefined holds initialization during the access check. null lets the
// editor follow its usual startup path. The server supplies the restored ID.
export function useCheckoutReturn(
  sessionId: Id<'paintingSessions'> | null,
  userId: string | null,
  authReady: boolean
): Id<'paintingSessions'> | null | undefined {
  const [pending, setPending] = useState(readCheckoutReturn)
  const { isLoading, isAuthenticated } = useConvexAuth()
  // Forget the initial return once a painting opens. Starting a new canvas
  // later in the same editor must never resume this checkout again.
  if (sessionId && pending) setPending(null)
  const id = pending && authReady && userId === pending.userId ? pending.sessionId : null
  const access = useQuery(
    api.paintingSessions.getSession,
    id && isAuthenticated
      ? {
          sessionId: id,
          guestKey: getGuestKey(id) || undefined,
          editKey: getEditKey(id) || undefined,
        }
      : 'skip'
  )
  const waitingForAccess = !!id && (isLoading || (isAuthenticated && access === undefined))
  const waiting = !!pending && (!authReady || waitingForAccess)

  useEffect(() => {
    if (!pending || waiting) return
    try {
      window.sessionStorage.removeItem(STORAGE_KEY)
    } catch {
      // A browser can revoke storage access between reading and consuming.
    }
    try {
      const url = new URL(window.location.href)
      url.searchParams.delete('purchase')
      url.searchParams.delete('checkout_id')
      window.history.replaceState(window.history.state, '', url)
    } catch {
      // History restrictions should not prevent opening the painting.
    }
  }, [pending, waiting])

  if (waiting) return undefined
  return access?.status === 'ok' ? access.session._id : null
}
