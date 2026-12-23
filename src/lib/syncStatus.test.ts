import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const mutation = vi.fn()
const query = vi.fn()
let wsConnected = true
let connectionListeners = new Set<(state: { isWebSocketConnected: boolean }) => void>()

vi.mock('./convex', () => ({
  convexHigh: {
    mutation: (...args: unknown[]) => mutation(...args),
    query: (...args: unknown[]) => query(...args),
    connectionState: () => ({ isWebSocketConnected: wsConnected }),
    subscribeToConnectionState: (cb: (state: { isWebSocketConnected: boolean }) => void) => {
      connectionListeners.add(cb)
      return () => {
        connectionListeners.delete(cb)
      }
    },
  },
}))

const STORAGE_KEY = 'wepaintai:pendingStrokes:v1'
const SESSION = 'session-1'
const EDIT_KEY = 'e'.repeat(48)

function strokeArgs(extra: Record<string, unknown> = {}) {
  return {
    sessionId: SESSION,
    userColor: '#000',
    points: [{ x: 1, y: 1 }],
    brushColor: '#000',
    brushSize: 4,
    opacity: 1,
    ...extra,
  } as never
}

let local: Map<string, string>
let sessionStore: Map<string, string>
let windowListeners: Map<string, Set<() => void>>

function storage(map: Map<string, string>) {
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  }
}

/** Fresh syncStatus + guestKey module instances over the stubbed storage. */
async function load() {
  vi.resetModules()
  const sync = await import('./syncStatus')
  const keys = await import('../utils/guestKey')
  return { sync, keys }
}

beforeEach(() => {
  local = new Map()
  sessionStore = new Map()
  windowListeners = new Map()
  wsConnected = true
  connectionListeners = new Set()
  vi.stubGlobal('window', {
    localStorage: storage(local),
    sessionStorage: storage(sessionStore),
    addEventListener: (event: string, cb: () => void) => {
      let set = windowListeners.get(event)
      if (!set) {
        set = new Set()
        windowListeners.set(event, set)
      }
      set.add(cb)
    },
    removeEventListener: (event: string, cb: () => void) => {
      windowListeners.get(event)?.delete(cb)
    },
  })
  mutation.mockReset()
  query.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('stroke replay queue and edit links', () => {
  test('never persists the edit key; replays with the current key from sessionStorage', async () => {
    const { sync, keys } = await load()
    keys.setEditKey(SESSION, EDIT_KEY)

    const pending = sync.reportSyncFailure(new Error('Connection lost'), strokeArgs({ editKey: EDIT_KEY }))
    const persisted = local.get(STORAGE_KEY) ?? ''
    expect(persisted).not.toContain(EDIT_KEY)
    expect(persisted).not.toContain('editKey')
    expect(JSON.parse(persisted).strokes[0].usesEditLink).toBe(true)

    // The owner rotated the link and the collaborator opened the new one
    const rotated = 'r'.repeat(48)
    keys.setEditKey(SESSION, rotated)
    mutation.mockResolvedValueOnce('stroke-id')
    expect(await sync.retrySync()).toBe(true)
    expect(mutation).toHaveBeenCalledTimes(1)
    expect(mutation.mock.calls[0][1]).toMatchObject({ sessionId: SESSION, editKey: rotated })
    expect(await pending).toBe('stroke-id')
    expect(local.has(STORAGE_KEY)).toBe(false)
  })

  test('a stroke whose edit link is gone is dropped with a notice and does not block later strokes', async () => {
    const { sync, keys } = await load()
    keys.setEditKey(SESSION, EDIT_KEY)
    const revoked = sync.reportSyncFailure(new Error('Unauthorized'), strokeArgs({ editKey: EDIT_KEY }))
    // An owner stroke for another session queued behind it
    const later = sync.enqueueStroke(strokeArgs({ sessionId: 'session-2' }))

    // Backend confirmed the link no longer grants edit access
    keys.removeEditKey(SESSION)
    mutation.mockResolvedValueOnce('later-id')
    query.mockResolvedValue({ _id: 'user' })
    expect(await sync.retrySync()).toBe(true)

    expect(await revoked).toBeUndefined()
    expect(await later).toBe('later-id')
    expect(mutation).toHaveBeenCalledTimes(1) // the revoked stroke was never sent
    expect(sync.getSyncStatus()).toMatchObject({ status: 'ok', droppedForAccessCount: 1 })
    expect(sync.hasPendingStrokes()).toBe(false)
  })

  test('dropEditLinkStrokes drops only edit-link strokes for that session and counts them', async () => {
    const { sync } = await load()
    const a = sync.enqueueStroke(strokeArgs({ editKey: EDIT_KEY }))
    const b = sync.enqueueStroke(strokeArgs()) // owner access: kept across auth outages
    const c = sync.enqueueStroke(strokeArgs({ sessionId: 'other', editKey: 'x'.repeat(48) }))

    expect(sync.dropEditLinkStrokes(SESSION)).toBe(1)
    expect(await a).toBeUndefined()
    expect(sync.getSyncStatus().droppedForAccessCount).toBe(1)
    const stored = JSON.parse(local.get(STORAGE_KEY) ?? '{}')
    expect(stored.strokes).toHaveLength(2)
    expect(JSON.stringify(stored)).not.toContain('x'.repeat(48))

    sync.dismissDroppedNotice()
    expect(sync.getSyncStatus().droppedForAccessCount).toBe(0)
    sync.discardAllPendingChanges()
    expect(sync.getSyncStatus()).toMatchObject({ status: 'ok', pendingStrokeCount: 0 })
    expect(await b).toBeUndefined()
    expect(await c).toBeUndefined()
    expect(sync.hasPendingStrokes()).toBe(false)
    expect(local.has(STORAGE_KEY)).toBe(false)
  })

  test('owner strokes are retained across an auth outage (expired JWT) rather than dropped', async () => {
    const { sync } = await load()
    const pending = sync.reportSyncFailure(new Error('Unauthorized'), strokeArgs())
    mutation.mockRejectedValueOnce(new Error('Unauthorized'))
    expect(await sync.retrySync()).toBe(false)
    expect(sync.hasPendingStrokes()).toBe(true)

    mutation.mockResolvedValueOnce('after-reauth')
    expect(await sync.retrySync()).toBe(true)
    expect(await pending).toBe('after-reauth')
  })

  test('rehydration strips edit keys from a legacy persisted queue', async () => {
    local.set(
      STORAGE_KEY,
      JSON.stringify({ savedAt: Date.now(), kind: 'auth', strokes: [strokeArgs({ editKey: EDIT_KEY })] }),
    )
    const { sync } = await load()
    expect(sync.hasPendingStrokes()).toBe(true)
    const rewritten = local.get(STORAGE_KEY) ?? ''
    expect(rewritten).not.toContain(EDIT_KEY)
    expect(JSON.parse(rewritten).strokes[0]).toMatchObject({ usesEditLink: true })
  })

  test('an anonymous revoked collaborator is not left with a stuck sign-in banner', async () => {
    const { sync, keys } = await load()
    keys.setEditKey(SESSION, EDIT_KEY)
    // Anonymous: the auth probe would return null
    query.mockResolvedValue(null)

    // Revocation lands mid-stroke: a live-stroke write fails (nothing queued)
    sync.reportSyncFailure(new Error('Unauthorized'))
    expect(sync.getSyncStatus()).toMatchObject({ status: 'error', kind: 'auth' })
    // getSession confirms canEdit === false -> key removed, edit-link strokes dropped
    keys.removeEditKey(SESSION)
    expect(sync.dropEditLinkStrokes(SESSION)).toBe(0)
    expect(sync.getSyncStatus()).toMatchObject({ status: 'ok', droppedForAccessCount: 0 })

    // Same, but with a queued stroke dropped during replay
    const queued = sync.reportSyncFailure(new Error('Unauthorized'), strokeArgs({ editKey: EDIT_KEY }))
    expect(await sync.retrySync()).toBe(true)
    expect(await queued).toBeUndefined()
    expect(query).not.toHaveBeenCalled()
    expect(sync.getSyncStatus()).toMatchObject({ status: 'ok', droppedForAccessCount: 1 })
  })

  test('strips userId from queued and replayed addStroke payloads', async () => {
    const { sync } = await load()
    const pending = sync.reportSyncFailure(
      new Error('Connection lost'),
      strokeArgs({ userId: 'stale-user-id' }),
    )
    const persisted = local.get(STORAGE_KEY) ?? ''
    expect(persisted).not.toContain('stale-user-id')
    expect(persisted).not.toContain('userId')

    mutation.mockResolvedValueOnce('replayed-id')
    expect(await sync.retrySync()).toBe(true)
    expect(mutation.mock.calls[0][1]).not.toHaveProperty('userId')
    expect(await pending).toBe('replayed-id')
  })

  test('concurrent dropEditLinkStrokes during retrySync does not leave a stuck error banner', async () => {
    const { sync, keys } = await load()
    keys.setEditKey(SESSION, EDIT_KEY)

    let rejectInFlight!: (err: Error) => void
    mutation.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectInFlight = reject
        }),
    )

    const queued = sync.reportSyncFailure(new Error('Unauthorized'), strokeArgs({ editKey: EDIT_KEY }))
    const retryPromise = sync.retrySync()

    // While the replay mutation is in flight, revocation drops the edit-link stroke
    keys.removeEditKey(SESSION)
    expect(sync.dropEditLinkStrokes(SESSION)).toBe(1)
    expect(sync.getSyncStatus()).toMatchObject({ status: 'ok', droppedForAccessCount: 1 })

    // Now the in-flight mutation rejects — must NOT flip status back to 'error'
    rejectInFlight(new Error('Unauthorized'))
    expect(await retryPromise).toBe(true)
    expect(await queued).toBeUndefined()
    expect(sync.getSyncStatus()).toMatchObject({ status: 'ok', droppedForAccessCount: 1 })
  })

  test('poisons Unauthorized strokes when caller is verified authenticated so later strokes are not jammed', async () => {
    const { sync } = await load()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    query.mockResolvedValue({ _id: 'verified-user' })

    const denied = sync.reportSyncFailure(new Error('Unauthorized'), strokeArgs({ sessionId: 'other-private' }))
    const valid = sync.enqueueStroke(strokeArgs({ sessionId: 'my-session' }))

    mutation
      .mockRejectedValueOnce(new Error('Unauthorized'))
      .mockRejectedValueOnce(new Error('Unauthorized'))
      .mockRejectedValueOnce(new Error('Unauthorized'))
      .mockResolvedValueOnce('valid-stroke-id')

    expect(await sync.retrySync()).toBe(false)
    expect(await sync.retrySync()).toBe(false)
    expect(await sync.retrySync()).toBe(true)

    expect(await denied).toBeUndefined()
    expect(await valid).toBe('valid-stroke-id')
    expect(sync.hasPendingStrokes()).toBe(false)
    expect(sync.getSyncStatus().status).toBe('ok')
    errorSpy.mockRestore()
  })

  test('auto-replays queued strokes on WebSocket reconnect (false -> true) and window online', async () => {
    const { sync } = await load()

    // WebSocket disconnect -> enqueue -> WebSocket reconnect triggers auto-replay
    wsConnected = false
    connectionListeners.forEach((cb) => cb({ isWebSocketConnected: false }))
    const first = sync.reportSyncFailure(new Error('Network down'), strokeArgs())
    mutation.mockResolvedValueOnce('ws-replayed-id')

    wsConnected = true
    connectionListeners.forEach((cb) => cb({ isWebSocketConnected: true }))
    expect(await first).toBe('ws-replayed-id')
    expect(sync.getSyncStatus().status).toBe('ok')

    // Browser 'online' event triggers auto-replay too
    const second = sync.reportSyncFailure(new Error('Offline'), strokeArgs())
    mutation.mockResolvedValueOnce('online-replayed-id')
    windowListeners.get('online')?.forEach((cb) => cb())
    expect(await second).toBe('online-replayed-id')
    expect(sync.getSyncStatus().status).toBe('ok')
  })
})
