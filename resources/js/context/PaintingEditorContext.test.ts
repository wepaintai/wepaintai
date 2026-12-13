// @vitest-environment happy-dom
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Id } from '../lib/types'
import type { P2PManagerOptions } from '../lib/webrtc/P2PManager'

interface MockP2PInstance {
  options: P2PManagerOptions
  init: ReturnType<typeof vi.fn>
  destroy: ReturnType<typeof vi.fn>
  sendPacket: ReturnType<typeof vi.fn>
  sendCursorPacket: ReturnType<typeof vi.fn>
  getMetrics: ReturnType<typeof vi.fn>
}

const { apiFetchMock, queryResponseMap, p2pInstances, authState } = vi.hoisted(() => ({
  apiFetchMock: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ ok: true })),
  queryResponseMap: new Map<string, unknown>(),
  p2pInstances: [] as MockP2PInstance[],
  authState: {
    user: null as { _id: string; name: string; email: string; tokens: number; lifetimeTokensUsed: number; createdAt: number; updatedAt: number } | null,
  },
}))

vi.mock('../lib/auth', () => ({
  useAuthState: () => ({
    user: authState.user,
    userId: authState.user?._id ?? null,
    isAuthenticated: Boolean(authState.user),
    isSignedIn: Boolean(authState.user),
    isLoaded: true,
    isLoading: false,
    isAuthDisabled: false,
  }),
  signInWithGoogle: vi.fn(),
  signOut: vi.fn(async () => undefined),
}))

vi.mock('../lib/api', async () => {
  return {
    ApiError: class ApiError extends Error {
      status: number
      constructor(message: string, status: number) {
        super(message)
        this.status = status
      }
    },
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    emitTopic: vi.fn(),
    subscribeTopic: () => () => {},
    subscribeSessionRealtime: () => () => {},
    subscribeRealtimeStatus: () => () => {},
    isRealtimeConnected: () => true,
    useApiQuery: (url: string | null) => {
      if (!url) {
        return { data: undefined, isLoading: false, error: null, refetch: vi.fn(async () => undefined) }
      }
      const response = queryResponseMap.get(url)
      return {
        data: typeof response === 'function' ? response(url) : response,
        isLoading: false,
        error: null,
        refetch: vi.fn(async () => undefined),
      }
    },
  }
})

vi.mock('../lib/webrtc/P2PManager', () => ({
  createHttpSignalingClient: () => ({
    joinSession: vi.fn(async () => ({ peers: [], mode: 'mesh' as const })),
    sendSignal: vi.fn(async () => undefined),
    getSignals: vi.fn(async () => []),
    deleteSignals: vi.fn(async () => undefined),
    leaveSession: vi.fn(async () => undefined),
  }),
  P2PManager: class MockP2PManager {
    options: P2PManagerOptions
    init = vi.fn(async () => {
      this.options.onModeChanged?.('mesh')
    })
    destroy = vi.fn(async () => undefined)
    sendPacket = vi.fn()
    sendCursorPacket = vi.fn()
    getMetrics = vi.fn(() => ({
      connectedPeers: 0,
      latency: 0,
      packetsSent: 0,
      packetsReceived: 0,
      bytesTransferred: 0,
    }))
    constructor(options: P2PManagerOptions) {
      this.options = options
      p2pInstances.push(this)
    }
  },
}))

const { PaintingEditorProvider, usePaintingEditor, usePaintingEditorController } = await import('./PaintingEditorContext')

describe('PaintingEditorContext', () => {
  let container: HTMLDivElement
  let root: Root | null = null

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    apiFetchMock.mockReset()
    apiFetchMock.mockResolvedValue({ ok: true })
    queryResponseMap.clear()
    p2pInstances.length = 0
    authState.user = null
  })

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount()
      })
      root = null
    }
    container.remove()
  })

  test('exposes read-only capabilities and suppresses P2P initialization for viewers', async () => {
    const sessionId = 'session_viewer' as Id<'paintingSessions'>
    queryResponseMap.set(`/app/sessions/${sessionId}`, {
      status: 'ok',
      isOwner: false,
      canEdit: false,
      session: {
        _id: sessionId,
        _creationTime: 1,
        name: 'Public Canvas',
        isPublic: true,
        hasGuestOwner: false,
        hasEditLink: false,
        canvasWidth: 800,
        canvasHeight: 600,
        strokeCounter: 0,
      },
    })
    queryResponseMap.set(`/app/sessions/${sessionId}/strokes`, [])
    queryResponseMap.set(`/app/sessions/${sessionId}/strokes/availability`, { canUndo: false, canRedo: false })
    queryResponseMap.set(`/app/sessions/${sessionId}/presence`, [])
    queryResponseMap.set(`/app/sessions/${sessionId}/images`, [])
    queryResponseMap.set(`/app/sessions/${sessionId}/paint-layers`, [
      { _id: 'layer_1', _creationTime: 1, sessionId, name: 'Layer 1', layerOrder: 0, visible: true, opacity: 1, createdAt: 1 },
    ])

    let captured: ReturnType<typeof usePaintingEditor> | null = null
    function Probe() {
      captured = usePaintingEditor()
      return null
    }
    function Harness() {
      const value = usePaintingEditorController({ sessionId })
      return React.createElement(PaintingEditorProvider, { value }, React.createElement(Probe))
    }

    root = createRoot(container)
    await act(async () => {
      root?.render(React.createElement(Harness))
    })

    expect(captured).not.toBeNull()
    expect(captured!.sessionReady).toBe(true)
    expect(captured!.isOwner).toBe(false)
    expect(captured!.canEdit).toBe(false)
    expect(p2pInstances).toHaveLength(0)
  })

  test('initializes P2P and forwards unified layer reorder to Laravel endpoint for editors', async () => {
    const sessionId = 'session_owner' as Id<'paintingSessions'>
    authState.user = {
      _id: 'user_1',
      name: 'Alice',
      email: 'alice@example.com',
      tokens: 10,
      lifetimeTokensUsed: 0,
      createdAt: 1,
      updatedAt: 1,
    }
    queryResponseMap.set(`/app/sessions/${sessionId}`, {
      status: 'ok',
      isOwner: true,
      canEdit: true,
      session: {
        _id: sessionId,
        _creationTime: 1,
        name: 'My Canvas',
        createdBy: 'user_1',
        isPublic: false,
        hasGuestOwner: false,
        hasEditLink: false,
        canvasWidth: 800,
        canvasHeight: 600,
        strokeCounter: 0,
      },
    })
    queryResponseMap.set(`/app/sessions/${sessionId}/strokes`, [])
    queryResponseMap.set(`/app/sessions/${sessionId}/strokes/availability`, { canUndo: false, canRedo: false })
    queryResponseMap.set(`/app/sessions/${sessionId}/presence`, [])
    queryResponseMap.set(`/app/sessions/${sessionId}/images`, [])
    queryResponseMap.set(`/app/sessions/${sessionId}/paint-layers`, [
      { _id: 'layer_1', _creationTime: 1, sessionId, name: 'Layer 1', layerOrder: 0, visible: true, opacity: 1, createdAt: 1 },
    ])

    let captured: ReturnType<typeof usePaintingEditor> | null = null
    function Probe() {
      captured = usePaintingEditor()
      return null
    }
    function Harness() {
      const value = usePaintingEditorController({ sessionId })
      return React.createElement(PaintingEditorProvider, { value }, React.createElement(Probe))
    }

    root = createRoot(container)
    await act(async () => {
      root?.render(React.createElement(Harness))
    })

    expect(captured!.isOwner).toBe(true)
    expect(captured!.canEdit).toBe(true)
    expect(p2pInstances.length).toBeGreaterThanOrEqual(1)

    await act(async () => {
      await captured!.reorderLayer('layer_1', 2)
    })

    expect(apiFetchMock).toHaveBeenCalledWith(
      `/app/sessions/${sessionId}/layers/reorder`,
      expect.objectContaining({
        method: 'POST',
        body: expect.objectContaining({
          layerId: 'layer_1',
          newOrder: 2,
        }),
      }),
    )
  })
})
