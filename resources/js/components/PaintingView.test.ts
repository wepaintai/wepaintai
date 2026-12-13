// @vitest-environment happy-dom
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Id } from '../lib/types'

const { apiFetchMock, queryResponseMap, authState } = vi.hoisted(() => ({
  apiFetchMock: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ sessionId: 'session_created' })),
  queryResponseMap: new Map<string, unknown>(),
  authState: {
    user: null as {
      _id: string
      name: string
      email: string
      tokens: number
      lifetimeTokensUsed: number
      createdAt: number
      updatedAt: number
    } | null,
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

vi.mock('../lib/api', () => ({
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
}))

vi.mock('../lib/webrtc/P2PManager', () => ({
  createHttpSignalingClient: () => ({
    joinSession: vi.fn(async () => ({ peers: [], mode: 'mesh' as const })),
    sendSignal: vi.fn(async () => undefined),
    getSignals: vi.fn(async () => []),
    deleteSignals: vi.fn(async () => undefined),
    leaveSession: vi.fn(async () => undefined),
  }),
  P2PManager: class {
    init = vi.fn(async () => undefined)
    destroy = vi.fn(async () => undefined)
    sendPacket = vi.fn()
    sendCursorPacket = vi.fn()
    getMetrics = vi.fn(() => null)
  },
}))

// Stub KonvaCanvas since happy-dom does not provide a 2D canvas context
vi.mock('./KonvaCanvas', () => ({
  KonvaCanvas: React.forwardRef(function StubKonvaCanvas(
    props: { sessionId: string | null; canEdit?: boolean },
    ref: React.Ref<unknown>,
  ) {
    React.useImperativeHandle(ref, () => ({
      captureCanvas: async () => null,
      exportImage: async () => undefined,
      resetZoom: () => undefined,
    }))
    return React.createElement('div', {
      'data-testid': 'konva-canvas',
      'data-session-id': props.sessionId ?? '',
      'data-can-edit': String(Boolean(props.canEdit)),
    })
  }),
}))

const { PaintingView } = await import('./PaintingView')

describe('PaintingView', () => {
  let container: HTMLDivElement
  let root: Root | null = null

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    window.localStorage.clear()
    window.sessionStorage.clear()
    window.history.replaceState(null, '', '/')
    apiFetchMock.mockReset()
    apiFetchMock.mockResolvedValue({ sessionId: 'session_created' })
    queryResponseMap.clear()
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

  test('renders read-only public session from URL query parameter', async () => {
    const sessionId = '11111111-1111-7111-8111-111111111111' as Id<'paintingSessions'>
    window.history.replaceState(null, '', `/?session=${sessionId}`)

    queryResponseMap.set(`/app/sessions/${sessionId}`, {
      status: 'ok',
      isOwner: false,
      canEdit: false,
      session: {
        _id: sessionId,
        _creationTime: 1,
        name: 'Shared Art',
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

    root = createRoot(container)
    await act(async () => {
      root?.render(React.createElement(PaintingView))
    })

    const canvas = container.querySelector('[data-testid="konva-canvas"]')
    expect(canvas?.getAttribute('data-session-id')).toBe(sessionId)
    expect(canvas?.getAttribute('data-can-edit')).toBe('false')
  })

  test('renders editable owner session when signed in', async () => {
    const sessionId = '22222222-2222-7222-8222-222222222222' as Id<'paintingSessions'>
    window.history.replaceState(null, '', `/?session=${sessionId}`)
    authState.user = {
      _id: 'user_owner',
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
        name: 'Alice Canvas',
        createdBy: 'user_owner',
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
    queryResponseMap.set('/app/tokens/balance', { tokens: 10, lifetimeUsed: 0 })

    root = createRoot(container)
    await act(async () => {
      root?.render(React.createElement(PaintingView))
    })

    const canvas = container.querySelector('[data-testid="konva-canvas"]')
    expect(canvas?.getAttribute('data-session-id')).toBe(sessionId)
    expect(canvas?.getAttribute('data-can-edit')).toBe('true')
  })
})
