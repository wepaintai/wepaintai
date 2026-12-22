import { ConvexClient } from 'convex/browser'
import { useEffect, useSyncExternalStore } from 'react'
import { authClient } from './auth-client'

/**
 * Presence (cursor) traffic runs on its own Convex connection so frequent,
 * low-priority cursor updates can never queue ahead of stroke saves on the
 * main client. It is lazily instantiated only when presence is actually sent
 * (never eagerly on `/login` or view-only sessions) and authenticated from the
 * same Better Auth token source as the main client.
 */
let presenceClient: ConvexClient | null = null

// --- auth readiness -------------------------------------------------------
// Presence for a signed-in user must not go out before the presence client's
// auth settles, or the server would see an anonymous caller.
type PresenceAuthState = { ready: boolean; authenticated: boolean }
let authState: PresenceAuthState = { ready: false, authenticated: false }
let appliedAuthState: PresenceAuthState | null = null
const authListeners = new Set<() => void>()

function setAuthState(next: PresenceAuthState) {
  if (authState.ready === next.ready && authState.authenticated === next.authenticated) {
    return
  }
  authState = next
  authListeners.forEach((listener) => listener())
}

export function subscribePresenceAuth(listener: () => void): () => void {
  authListeners.add(listener)
  return () => {
    authListeners.delete(listener)
  }
}

type DesiredAuth =
  | { pending: true; sessionId: null }
  | { pending: false; sessionId: string | null }

let desiredAuth: DesiredAuth = { pending: true, sessionId: null }
let appliedAuthSessionId: string | null | undefined = undefined

async function fetchPresenceToken(): Promise<string | null> {
  try {
    const result = await (
      authClient as unknown as {
        convex: {
          token: (opts: {
            fetchOptions: { throw: false }
          }) => Promise<{ data?: { token?: string | null } | null }>
        }
      }
    ).convex.token({ fetchOptions: { throw: false } })
    return result?.data?.token ?? null
  } catch {
    return null
  }
}

function applyAuthToClient(client: ConvexClient) {
  if (desiredAuth.pending) {
    setAuthState({ ready: false, authenticated: false })
    return
  }
  const nextSessionId = desiredAuth.sessionId
  if (appliedAuthSessionId === nextSessionId) {
    if (appliedAuthState) {
      setAuthState(appliedAuthState)
    }
    return
  }
  appliedAuthSessionId = nextSessionId
  appliedAuthState = null

  if (!nextSessionId) {
    client.client.clearAuth()
    appliedAuthState = { ready: true, authenticated: false }
    setAuthState(appliedAuthState)
    return
  }

  setAuthState({ ready: false, authenticated: false })
  client.setAuth(fetchPresenceToken, (isAuthenticated) => {
    if (appliedAuthSessionId === nextSessionId) {
      appliedAuthState = { ready: true, authenticated: isAuthenticated }
      if (!desiredAuth.pending) {
        setAuthState(appliedAuthState)
      }
    }
  })
}

export function getPresenceClient(): ConvexClient | null {
  if (typeof window === 'undefined') return null
  if (!presenceClient) {
    presenceClient = new ConvexClient(import.meta.env.VITE_CONVEX_URL as string)
    appliedAuthSessionId = undefined
    appliedAuthState = null
    applyAuthToClient(presenceClient)
  }
  return presenceClient
}

export function getPresenceAuthState(): PresenceAuthState {
  if (!presenceClient && !desiredAuth.pending && !desiredAuth.sessionId) {
    return { ready: true, authenticated: false }
  }
  return authState
}

/**
 * Keep the presence client's auth in sync with the Better Auth session. Must
 * be rendered once inside the app (next to the main Convex provider). Does NOT
 * construct the secondary ConvexClient eagerly — only syncs auth immediately
 * if a client has already been lazily created.
 */
export function PresenceAuthSync() {
  const { data: session, isPending } = authClient.useSession()
  const sessionId = session?.session?.id ?? null

  useEffect(() => {
    if (isPending) {
      desiredAuth = { pending: true, sessionId: null }
      setAuthState({ ready: false, authenticated: false })
      return
    }
    desiredAuth = { pending: false, sessionId }
    if (presenceClient) {
      applyAuthToClient(presenceClient)
    } else if (!sessionId) {
      setAuthState({ ready: true, authenticated: false })
    } else {
      setAuthState({ ready: false, authenticated: false })
    }
  }, [isPending, sessionId])

  return null
}

// --- own presence row -------------------------------------------------------
// updatePresence returns the caller's presence id and a leave token. Several
// hook instances share a session, so keep them in a bounded module-level store.
export type SelfPresence = { presenceId: string; leaveToken: string }
const MAX_SELF_PRESENCE_ENTRIES = 50
const selfPresence = new Map<string, SelfPresence>()
const listeners = new Set<() => void>()

export function setSelfPresence(sessionId: string, value: SelfPresence | null) {
  const current = selfPresence.get(sessionId)
  if (value === null) {
    if (!current) return
    selfPresence.delete(sessionId)
  } else {
    if (
      current &&
      current.presenceId === value.presenceId &&
      current.leaveToken === value.leaveToken
    ) {
      return
    }
    selfPresence.delete(sessionId)
    selfPresence.set(sessionId, value)
    while (selfPresence.size > MAX_SELF_PRESENCE_ENTRIES) {
      const oldestKey = selfPresence.keys().next().value
      if (oldestKey === undefined) break
      selfPresence.delete(oldestKey)
    }
  }
  listeners.forEach((listener) => listener())
}

export function getSelfPresence(sessionId: string | null | undefined): SelfPresence | null {
  return sessionId ? selfPresence.get(sessionId) ?? null : null
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The opaque presence `_id` of this browser's own row in the session. */
export function useSelfPresenceId(sessionId: string | null | undefined): string | undefined {
  return useSyncExternalStore(
    subscribe,
    () => getSelfPresence(sessionId)?.presenceId,
    () => undefined
  )
}
