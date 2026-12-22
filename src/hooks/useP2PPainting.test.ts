import { describe, expect, test, vi } from 'vitest'
import { createP2PLiveStore } from '../lib/webrtc/p2pLiveStore'

vi.mock('convex/react', () => ({ useConvex: () => ({}) }))
vi.mock('../lib/webrtc/P2PManager', () => ({ P2PManager: class {} }))

const {
  MAX_ACTIVE_STROKES_PER_PEER,
  MAX_POINTS_PER_REMOTE_STROKE,
  applyP2PPacket,
  editorPeerIdsFromPresence,
  isPacketFromEditor,
} = await import('./useP2PPainting')

describe('P2P editor filtering', () => {
  test('editor set comes from presence user ids', () => {
    const ids = editorPeerIdsFromPresence([{ userId: 'u1' }, { userId: null }, {}, { userId: 'u2' }])
    expect([...ids].sort()).toEqual(['u1', 'u2'])
  })

  test('packets from peers outside the editor set are ignored', () => {
    const editors = editorPeerIdsFromPresence([{ userId: 'owner' }, { userId: 'collab' }])
    expect(isPacketFromEditor('collab', editors)).toBe(true)
    // After revoke the server clears the collaborator's presence row
    const afterRevoke = editorPeerIdsFromPresence([{ userId: 'owner' }])
    expect(isPacketFromEditor('collab', afterRevoke)).toBe(false)
    // No filter supplied: legacy behavior
    expect(isPacketFromEditor('anyone', null)).toBe(true)
  })
})

describe('applyP2PPacket per-peer caps', () => {
  test('caps active strokes per peer and evicts the oldest stroke when exceeded', () => {
    const store = createP2PLiveStore()
    for (let i = 0; i < MAX_ACTIVE_STROKES_PER_PEER + 2; i++) {
      applyP2PPacket(
        store,
        'peer_1',
        { t: 'pt', id: `stroke0${i}`, x: 0.1 * i, y: 0.2, p: 0.5 },
        [],
        1000 + i * 10,
      )
    }

    const peer1Strokes = Array.from(store.strokes.get().values()).filter(
      (s) => s.peerId === 'peer_1',
    )
    expect(peer1Strokes).toHaveLength(MAX_ACTIVE_STROKES_PER_PEER)
    // Oldest two strokes (stroke00, stroke01) were evicted
    expect(store.strokes.get().has('peer_1:stroke00')).toBe(false)
    expect(store.strokes.get().has('peer_1:stroke01')).toBe(false)
    expect(store.strokes.get().has(`peer_1:stroke0${MAX_ACTIVE_STROKES_PER_PEER + 1}`)).toBe(true)

    // Another peer gets its own independent stroke budget
    applyP2PPacket(store, 'peer_2', { t: 'pt', id: 'other001', x: 0.5, y: 0.5, p: 0.5 }, [], 2000)
    expect(store.strokes.get().size).toBe(MAX_ACTIVE_STROKES_PER_PEER + 1)
  })

  test('caps points per remote stroke at MAX_POINTS_PER_REMOTE_STROKE', () => {
    const store = createP2PLiveStore()
    for (let i = 0; i < MAX_POINTS_PER_REMOTE_STROKE + 25; i++) {
      applyP2PPacket(
        store,
        'peer_1',
        { t: 'pt', id: 'longstrk', x: 0.5, y: 0.5, p: 0.5 },
        [],
        1000 + i,
      )
    }
    const stroke = store.strokes.get().get('peer_1:longstrk')
    expect(stroke?.points).toHaveLength(MAX_POINTS_PER_REMOTE_STROKE)
  })
})
