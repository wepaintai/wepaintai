import { useCallback, useEffect, useRef, useState } from 'react'
import Echo from 'laravel-echo'
import Pusher from 'pusher-js'

declare global {
  interface Window {
    Pusher?: typeof Pusher
  }
}

export class ApiError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

export interface ApiFetchOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  body?: unknown
  guestKey?: string | null
  editKey?: string | null
  headers?: Record<string, string>
  signal?: AbortSignal
}

export type SessionTopic =
  | 'session'
  | 'strokes'
  | 'layers'
  | 'images'
  | 'presence'
  | 'liveStrokes'
  | 'webrtc'
  | 'ai'
  | 'tokens'
  | 'library'
  | 'prompts'

type TopicListener = (payload?: unknown) => void

const topicListeners = new Map<string, Set<TopicListener>>()

function topicKey(scope: string, topic: SessionTopic): string {
  return `${scope}:${topic}`
}

export function subscribeTopic(
  scope: string,
  topic: SessionTopic,
  listener: TopicListener,
): () => void {
  const key = topicKey(scope, topic)
  let set = topicListeners.get(key)
  if (!set) {
    set = new Set()
    topicListeners.set(key, set)
  }
  set.add(listener)
  return () => {
    set?.delete(listener)
    if (set && set.size === 0) {
      topicListeners.delete(key)
    }
  }
}

export function emitTopic(scope: string, topic: SessionTopic, payload?: unknown): void {
  const key = topicKey(scope, topic)
  const set = topicListeners.get(key)
  if (!set) return
  for (const listener of [...set]) {
    listener(payload)
  }
}

function readMetaCsrfToken(): string | null {
  if (typeof document === 'undefined') return null
  return document.querySelector<HTMLMetaElement>('meta[name="csrf-token"]')?.content || null
}

function readXsrfCookie(): string | null {
  if (typeof document === 'undefined') return null
  const match = document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/)
  return match ? decodeURIComponent(match[1]) : null
}

// ---------------------------------------------------------------------------
// Reverb / Laravel Echo singleton
// ---------------------------------------------------------------------------

type ConnectionListener = (connected: boolean) => void
const connectionListeners = new Set<ConnectionListener>()
let echoInstance: Echo<'reverb'> | null = null
let echoState: 'unconfigured' | 'connecting' | 'connected' | 'disconnected' = 'unconfigured'
let hasConnectedOnce = false

function notifyConnectionListeners(connected: boolean): void {
  for (const listener of [...connectionListeners]) {
    listener(connected)
  }
}

function setEchoState(next: 'connecting' | 'connected' | 'disconnected'): void {
  const prevConnected = isRealtimeConnected()
  const wasDisconnected = echoState === 'disconnected' || echoState === 'connecting'
  echoState = next
  const nowConnected = isRealtimeConnected()
  if (prevConnected !== nowConnected) {
    notifyConnectionListeners(nowConnected)
  }
  if (next === 'connected') {
    if (hasConnectedOnce && wasDisconnected) {
      // Reconnect gap-fill: refresh active session channels so no mutations
      // broadcast during the brief drop are missed.
      for (const [channelName, entry] of desiredSessionChannels.entries()) {
        if (!attachedChannels.has(channelName)) {
          attachChannel(channelName)
        }
        for (const topic of ['session', 'strokes', 'layers', 'images', 'presence'] as const) {
          emitTopic(entry.sessionId, topic)
        }
      }
    }
    hasConnectedOnce = true
  }
}

export function isRealtimeConnected(): boolean {
  if (echoState === 'unconfigured') {
    return typeof navigator === 'undefined' ? true : navigator.onLine
  }
  return echoState === 'connected'
}

export function subscribeRealtimeStatus(listener: ConnectionListener): () => void {
  connectionListeners.add(listener)
  return () => connectionListeners.delete(listener)
}

export function getSocketId(): string | null {
  try {
    return echoInstance?.socketId() ?? null
  } catch {
    return null
  }
}

const desiredSessionChannels = new Map<
  string,
  { sessionId: string; refs: number; guestKey?: string | null; editKey?: string | null }
>()
const attachedChannels = new Set<string>()

function attachChannel(channelName: string): void {
  if (!echoInstance || attachedChannels.has(channelName)) return
  const entry = desiredSessionChannels.get(channelName)
  if (!entry) return

  attachedChannels.add(channelName)
  const channel = echoInstance.private(channelName)
  channel.listen('.session.updated', (event: { kind?: SessionTopic; data?: unknown }) => {
    if (event?.kind) {
      emitTopic(entry.sessionId, event.kind, event.data)
    }
  })

  const pusherChannel = (channel as unknown as {
    subscription?: { bind?: (event: string, cb: () => void) => void }
  })?.subscription
  pusherChannel?.bind?.('pusher:subscription_succeeded', () => {
    for (const topic of ['session', 'strokes', 'layers', 'images', 'presence'] as const) {
      emitTopic(entry.sessionId, topic)
    }
  })
  pusherChannel?.bind?.('pusher:subscription_error', () => {
    attachedChannels.delete(channelName)
  })
}

function detachChannel(channelName: string): void {
  if (!attachedChannels.has(channelName)) return
  attachedChannels.delete(channelName)
  try {
    echoInstance?.leave(channelName)
  } catch {
    // Ignore cleanup errors on teardown
  }
}

export function configureRealtime(opts: {
  key?: string | null
  host?: string
  port?: number
  scheme?: string
}): void {
  if (typeof window === 'undefined' || echoInstance) return
  const key = opts.key?.trim()
  if (!key) return

  window.Pusher = Pusher
  echoState = 'connecting'
  const scheme = opts.scheme || 'http'
  const port = opts.port || (scheme === 'https' ? 443 : 8080)
  const configuredHost = opts.host || window.location.hostname
  const wsHost =
    (configuredHost === 'localhost' || configuredHost === '127.0.0.1') &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
      ? window.location.hostname
      : configuredHost

  echoInstance = new Echo({
    broadcaster: 'reverb',
    key,
    wsHost,
    wsPort: port,
    wssPort: port,
    forceTLS: scheme === 'https',
    enabledTransports: ['ws', 'wss'],
    namespace: false,
    authorizer: (channel: { name: string }) => ({
      authorize: (
        socketId: string,
        callback: (error: Error | null, data: { auth: string; channel_data?: string } | null) => void,
      ) => {
        const bareName = channel.name.replace(/^(?:private|presence)-/, '')
        const entry = desiredSessionChannels.get(bareName)
        const headers: Record<string, string> = {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        }
        const xsrfCookie = readXsrfCookie()
        const metaToken = readMetaCsrfToken()
        if (xsrfCookie) headers['X-XSRF-TOKEN'] = xsrfCookie
        else if (metaToken) headers['X-CSRF-TOKEN'] = metaToken
        if (entry?.guestKey) headers['X-Guest-Key'] = entry.guestKey
        if (entry?.editKey) headers['X-Edit-Key'] = entry.editKey

        void fetch('/broadcasting/auth', {
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: JSON.stringify({
            socket_id: socketId,
            channel_name: channel.name,
          }),
        })
          .then(async (res) => {
            if (!res.ok) {
              throw new Error(`Broadcast auth failed (${res.status})`)
            }
            return (await res.json()) as { auth: string; channel_data?: string }
          })
          .then((data) => callback(null, data))
          .catch((err) =>
            callback(err instanceof Error ? err : new Error(String(err)), null),
          )
      },
    }),
  })

  const connector = (echoInstance.connector as unknown as {
    pusher?: { connection?: { bind: (event: string, cb: () => void) => void } }
  })?.pusher?.connection

  connector?.bind('connected', () => setEchoState('connected'))
  connector?.bind('connecting', () => setEchoState('connecting'))
  connector?.bind('disconnected', () => setEchoState('disconnected'))
  connector?.bind('unavailable', () => setEchoState('disconnected'))
  connector?.bind('failed', () => setEchoState('disconnected'))

  // Attach any subscriptions requested before Echo finished initializing
  for (const channelName of desiredSessionChannels.keys()) {
    attachChannel(channelName)
  }
}

export function subscribeSessionRealtime(
  sessionId: string | null,
  guestKey?: string | null,
  editKey?: string | null,
): () => void {
  if (!sessionId) return () => {}

  const channelName = `sessions.${sessionId}`
  const existing = desiredSessionChannels.get(channelName)
  const keysChanged =
    Boolean(existing) &&
    (existing?.guestKey !== guestKey || existing?.editKey !== editKey)

  desiredSessionChannels.set(channelName, {
    sessionId,
    refs: (existing?.refs ?? 0) + 1,
    guestKey,
    editKey,
  })

  if (keysChanged && attachedChannels.has(channelName)) {
    detachChannel(channelName)
  }
  attachChannel(channelName)

  return () => {
    const current = desiredSessionChannels.get(channelName)
    if (!current) return
    const nextRefs = current.refs - 1
    if (nextRefs <= 0) {
      desiredSessionChannels.delete(channelName)
      detachChannel(channelName)
    } else {
      desiredSessionChannels.set(channelName, { ...current, refs: nextRefs })
    }
  }
}

// ---------------------------------------------------------------------------
// Core fetch helper
// ---------------------------------------------------------------------------

export async function apiFetch<T = unknown>(
  url: string,
  options: ApiFetchOptions = {},
): Promise<T> {
  const method = options.method ?? 'GET'
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.headers ?? {}),
  }

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
  }

  if (method !== 'GET') {
    const xsrfCookie = readXsrfCookie()
    const metaToken = readMetaCsrfToken()
    if (xsrfCookie) {
      headers['X-XSRF-TOKEN'] = xsrfCookie
    } else if (metaToken) {
      headers['X-CSRF-TOKEN'] = metaToken
    }
  }

  const socketId = getSocketId()
  if (socketId) {
    headers['X-Socket-ID'] = socketId
  }

  if (options.guestKey) {
    headers['X-Guest-Key'] = options.guestKey
  }
  if (options.editKey) {
    headers['X-Edit-Key'] = options.editKey
  }

  const response = await fetch(url, {
    method,
    headers,
    credentials: 'same-origin',
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  })

  if (!response.ok) {
    let message = `Request failed (${response.status})`
    try {
      const data = (await response.json()) as { error?: string; message?: string }
      if (typeof data?.error === 'string' && data.error) {
        message = data.error
      } else if (typeof data?.message === 'string' && data.message) {
        message = data.message
      }
    } catch {
      // Non-JSON error body
    }
    throw new ApiError(message, response.status)
  }

  if (response.status === 204) {
    return undefined as T
  }

  return (await response.json()) as T
}

// ---------------------------------------------------------------------------
// Reactive query hook backed by HTTP + Reverb topic invalidation
// ---------------------------------------------------------------------------

export interface UseApiQueryOptions {
  enabled?: boolean
  scope?: string
  topics?: SessionTopic[]
  guestKey?: string | null
  editKey?: string | null
  pollIntervalMs?: number
}

export function useApiQuery<T>(
  url: string | null,
  options: UseApiQueryOptions = {},
): {
  data: T | undefined
  isLoading: boolean
  error: Error | null
  refetch: () => Promise<void>
} {
  const {
    enabled = true,
    scope = 'global',
    topics = [],
    guestKey = null,
    editKey = null,
    pollIntervalMs,
  } = options

  const activeUrl = enabled ? url : null
  const [state, setState] = useState<{
    url: string | null
    data: T | undefined
    error: Error | null
    isLoading: boolean
  }>({
    url: null,
    data: undefined,
    error: null,
    isLoading: Boolean(activeUrl),
  })
  const versionRef = useRef(0)

  const refetch = useCallback(async () => {
    if (!activeUrl) {
      setState({ url: null, data: undefined, error: null, isLoading: false })
      return
    }

    const requestVersion = ++versionRef.current
    try {
      const result = await apiFetch<T>(activeUrl, { guestKey, editKey })
      if (requestVersion === versionRef.current) {
        setState({ url: activeUrl, data: result, error: null, isLoading: false })
      }
    } catch (err) {
      if (requestVersion === versionRef.current) {
        setState((prev) => ({
          url: activeUrl,
          data: prev.url === activeUrl ? prev.data : undefined,
          error: err instanceof Error ? err : new Error(String(err)),
          isLoading: false,
        }))
      }
    }
  }, [activeUrl, guestKey, editKey])

  useEffect(() => {
    if (!activeUrl) {
      setState({ url: null, data: undefined, error: null, isLoading: false })
      return
    }
    setState((prev) =>
      prev.url === activeUrl
        ? { ...prev, isLoading: true }
        : { url: activeUrl, data: undefined, error: null, isLoading: true },
    )
    void refetch()
  }, [activeUrl, refetch])

  const topicsKey = topics.join(',')
  useEffect(() => {
    if (!activeUrl || !topicsKey) return
    const unsubs = topicsKey
      .split(',')
      .filter(Boolean)
      .map((topic) => subscribeTopic(scope, topic as SessionTopic, () => void refetch()))
    return () => {
      for (const unsub of unsubs) unsub()
    }
  }, [activeUrl, scope, topicsKey, refetch])

  useEffect(() => {
    if (!activeUrl || !pollIntervalMs || pollIntervalMs <= 0) return
    const id = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void refetch()
      }
    }, pollIntervalMs)
    return () => window.clearInterval(id)
  }, [activeUrl, pollIntervalMs, refetch])

  const matchesActive = activeUrl !== null && state.url === activeUrl
  return {
    data: matchesActive ? state.data : undefined,
    isLoading: activeUrl !== null && (!matchesActive || state.isLoading),
    error: matchesActive ? state.error : null,
    refetch,
  }
}
