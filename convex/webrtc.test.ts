import { convexTest } from 'convex-test'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { api, internal } from './_generated/api'
import type { Id } from './_generated/dataModel'
import schema from './schema'
import { modules } from './test.setup'
import {
  MAX_DELETE_SIGNAL_IDS,
  MAX_GET_SIGNALS,
  MAX_ICE_CANDIDATE_LENGTH,
  MAX_PEER_ID_LENGTH,
  MAX_PENDING_SIGNALS_FROM,
  MAX_PENDING_SIGNALS_TO,
  MAX_SDP_LENGTH,
} from './webrtc'

const OWNER_AUTH = 'webrtc-owner'
const PEER_A_AUTH = 'webrtc-peer-a'
const PEER_B_AUTH = 'webrtc-peer-b'
const OUTSIDER_AUTH = 'webrtc-outsider'
const EDIT_KEY = 'webrtc-shared-edit-key-0123456789abcdef'

async function seedWebRTC() {
  const t = convexTest(schema, modules)
  const ids = await t.run(async (ctx) => {
    const ownerId = await ctx.db.insert('users', { authId: OWNER_AUTH, email: 'owner@example.com' })
    const peerAId = await ctx.db.insert('users', { authId: PEER_A_AUTH, email: 'a@example.com' })
    const peerBId = await ctx.db.insert('users', { authId: PEER_B_AUTH, email: 'b@example.com' })
    const outsiderId = await ctx.db.insert('users', {
      authId: OUTSIDER_AUTH,
      email: 'outsider@example.com',
    })
    const sessionId = await ctx.db.insert('paintingSessions', {
      createdBy: ownerId,
      isPublic: false,
      editKey: EDIT_KEY,
      canvasWidth: 800,
      canvasHeight: 600,
      strokeCounter: 0,
    })
    const otherSessionId = await ctx.db.insert('paintingSessions', {
      createdBy: outsiderId,
      isPublic: false,
      canvasWidth: 800,
      canvasHeight: 600,
      strokeCounter: 0,
    })
    return { ownerId, peerAId, peerBId, outsiderId, sessionId, otherSessionId }
  })

  return {
    t,
    ...ids,
    asOwner: t.withIdentity({ subject: OWNER_AUTH }),
    asPeerA: t.withIdentity({ subject: PEER_A_AUTH }),
    asPeerB: t.withIdentity({ subject: PEER_B_AUTH }),
    asOutsider: t.withIdentity({ subject: OUTSIDER_AUTH }),
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('WebRTC signaling authentication and identity binding', () => {
  test('rejects unauthenticated callers even with a valid editKey or guestKey, and getSignals returns [] cleanly', async () => {
    const { t, ownerId, sessionId } = await seedWebRTC()

    await expect(
      t.mutation(api.webrtc.joinP2PSession, { sessionId, editKey: EDIT_KEY }),
    ).rejects.toThrow('Unauthorized')
    await expect(
      t.mutation(api.webrtc.sendSignal, {
        sessionId,
        toPeerId: String(ownerId),
        type: 'offer',
        data: { type: 'offer', sdp: 'v=0' },
        editKey: EDIT_KEY,
      }),
    ).rejects.toThrow('Unauthorized')
    await expect(
      t.mutation(api.webrtc.deleteSignals, {
        sessionId,
        signalIds: [],
        editKey: EDIT_KEY,
      }),
    ).rejects.toThrow('Unauthorized')
    await expect(
      t.mutation(api.webrtc.leaveP2PSession, { sessionId, editKey: EDIT_KEY }),
    ).rejects.toThrow('Unauthorized')

    // Reactive query degrades cleanly instead of throwing
    expect(
      await t.query(api.webrtc.getSignals, { sessionId, editKey: EDIT_KEY }),
    ).toEqual([])
  })

  test('getSignals returns [] on missing, soft-deleted, or unauthorized sessions without throwing', async () => {
    const { t, ownerId, sessionId, asOwner, asOutsider } = await seedWebRTC()

    // Outsider without editKey gets []
    expect(await asOutsider.query(api.webrtc.getSignals, { sessionId })).toEqual([])

    // Soft-deleted session gets []
    await t.run(async (ctx) => {
      await ctx.db.patch(sessionId, { deletedAt: Date.now() })
    })
    expect(
      await asOwner.query(api.webrtc.getSignals, { sessionId, peerId: String(ownerId) }),
    ).toEqual([])

    // Hard-deleted session gets []
    await t.run(async (ctx) => {
      await ctx.db.delete(sessionId)
    })
    expect(await asOwner.query(api.webrtc.getSignals, { sessionId })).toEqual([])
  })

  test('binds peerId/fromPeerId strictly to ctx.auth user._id and blocks impersonation', async () => {
    const { t, ownerId, peerAId, peerBId, sessionId, asOwner, asPeerA, asPeerB } =
      await seedWebRTC()

    // Works when peerId / fromPeerId are omitted OR match user._id
    await asPeerA.mutation(api.webrtc.sendSignal, {
      sessionId,
      toPeerId: String(ownerId),
      type: 'offer',
      data: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' },
      editKey: EDIT_KEY,
    })
    await asPeerA.mutation(api.webrtc.sendSignal, {
      sessionId,
      fromPeerId: String(peerAId),
      toPeerId: String(ownerId),
      type: 'ice-candidate',
      data: { candidate: 'candidate:1 1 UDP 2122252543 192.0.2.1 54400 typ host', sdpMid: '0', sdpMLineIndex: 0 },
      editKey: EDIT_KEY,
    })

    // Impersonating another fromPeerId / peerId is rejected with Unauthorized
    await expect(
      asPeerA.mutation(api.webrtc.sendSignal, {
        sessionId,
        fromPeerId: String(peerBId),
        toPeerId: String(ownerId),
        type: 'offer',
        data: { type: 'offer', sdp: 'v=0' },
        editKey: EDIT_KEY,
      }),
    ).rejects.toThrow('Unauthorized')
    await expect(
      asPeerA.mutation(api.webrtc.joinP2PSession, {
        sessionId,
        peerId: String(ownerId),
        editKey: EDIT_KEY,
      }),
    ).rejects.toThrow('Unauthorized')
    expect(
      await asPeerB.query(api.webrtc.getSignals, {
        sessionId,
        peerId: String(ownerId),
        editKey: EDIT_KEY,
      }),
    ).toEqual([])
    await expect(
      asPeerB.mutation(api.webrtc.leaveP2PSession, {
        sessionId,
        peerId: String(ownerId),
        editKey: EDIT_KEY,
      }),
    ).rejects.toThrow('Unauthorized')

    // Owner sees both signals sent by peerA (attributed strictly to peerAId)
    const ownerSignals = await asOwner.query(api.webrtc.getSignals, { sessionId })
    expect(ownerSignals).toHaveLength(2)
    expect(ownerSignals.every((s) => s.fromPeerId === String(peerAId))).toBe(true)

    // PeerB cannot delete owner's signals (even with its own peerId or wrong peerId)
    await expect(
      asPeerB.mutation(api.webrtc.deleteSignals, {
        sessionId,
        peerId: String(ownerId),
        signalIds: [ownerSignals[0].id],
        editKey: EDIT_KEY,
      }),
    ).rejects.toThrow('Unauthorized')
    await asPeerB.mutation(api.webrtc.deleteSignals, {
      sessionId,
      signalIds: [ownerSignals[0].id],
      editKey: EDIT_KEY,
    })
    expect(await asOwner.query(api.webrtc.getSignals, { sessionId })).toHaveLength(2)

    // Owner deletes its own signals cleanly
    await asOwner.mutation(api.webrtc.deleteSignals, {
      sessionId,
      peerId: String(ownerId),
      signalIds: ownerSignals.map((s) => s.id),
    })
    expect(await asOwner.query(api.webrtc.getSignals, { sessionId })).toHaveLength(0)

    const allRemaining = await t.run((ctx) => ctx.db.query('webrtcSignals').collect())
    expect(allRemaining).toHaveLength(0)
  })
})

describe('WebRTC signal validation, bounds, and caps', () => {
  test('validates SDP/ICE payload shapes, mismatched types, and length limits', async () => {
    const { ownerId, sessionId, asPeerA } = await seedWebRTC()
    const send = (args: {
      toPeerId?: string
      type: 'offer' | 'answer' | 'ice-candidate'
      data: unknown
    }) =>
      asPeerA.mutation(api.webrtc.sendSignal, {
        sessionId,
        toPeerId: args.toPeerId ?? String(ownerId),
        type: args.type,
        data: args.data as never,
        editKey: EDIT_KEY,
      })

    // Arbitrary payloads rejected by validator
    await expect(send({ type: 'offer', data: { evil: 'payload' } })).rejects.toThrow()
    await expect(send({ type: 'offer', data: {} })).rejects.toThrow()

    // Mismatched type vs data rejected
    await expect(
      send({ type: 'offer', data: { type: 'answer', sdp: 'v=0' } }),
    ).rejects.toThrow('does not match')
    await expect(
      send({ type: 'offer', data: { candidate: 'candidate:1' } }),
    ).rejects.toThrow('does not match')
    await expect(
      send({ type: 'ice-candidate', data: { type: 'offer', sdp: 'v=0' } }),
    ).rejects.toThrow('does not match')

    // Length bounds
    await expect(
      send({ type: 'offer', data: { type: 'offer', sdp: '' } }),
    ).rejects.toThrow('SDP payload')
    await expect(
      send({ type: 'offer', data: { type: 'offer', sdp: 'x'.repeat(MAX_SDP_LENGTH + 1) } }),
    ).rejects.toThrow('SDP payload')
    await expect(
      send({
        type: 'ice-candidate',
        data: { candidate: 'c'.repeat(MAX_ICE_CANDIDATE_LENGTH + 1) },
      }),
    ).rejects.toThrow('ICE candidate exceeds')
    await expect(
      send({
        toPeerId: 'p'.repeat(MAX_PEER_ID_LENGTH + 1),
        type: 'offer',
        data: { type: 'offer', sdp: 'v=0' },
      }),
    ).rejects.toThrow('toPeerId')
    await expect(
      send({
        type: 'ice-candidate',
        data: { candidate: 'candidate:1', sdpMLineIndex: -1 },
      }),
    ).rejects.toThrow('sdpMLineIndex')

    // Valid edge cases: empty end-of-candidates ICE string and nullable fields
    await send({
      type: 'ice-candidate',
      data: { candidate: '', sdpMid: null, sdpMLineIndex: null, usernameFragment: null },
    })
    await send({
      type: 'answer',
      data: { type: 'answer', sdp: 'v'.repeat(MAX_SDP_LENGTH) },
    })
  })

  test('enforces pending signal caps per (sessionId, toPeerId) and (sessionId, fromPeerId)', async () => {
    const { ownerId, peerBId, sessionId, asPeerA } = await seedWebRTC()

    // Cap per (sessionId, toPeerId) = 50
    for (let i = 0; i < MAX_PENDING_SIGNALS_TO; i++) {
      await asPeerA.mutation(api.webrtc.sendSignal, {
        sessionId,
        toPeerId: String(ownerId),
        type: 'ice-candidate',
        data: { candidate: `candidate:${i}` },
        editKey: EDIT_KEY,
      })
    }
    await expect(
      asPeerA.mutation(api.webrtc.sendSignal, {
        sessionId,
        toPeerId: String(ownerId),
        type: 'ice-candidate',
        data: { candidate: 'candidate:overflow-to' },
        editKey: EDIT_KEY,
      }),
    ).rejects.toThrow('Too many pending signals for recipient')

    // PeerA can still send 50 more to peerB (reaching 100 total from peerA)
    for (let i = 0; i < MAX_PENDING_SIGNALS_FROM - MAX_PENDING_SIGNALS_TO; i++) {
      await asPeerA.mutation(api.webrtc.sendSignal, {
        sessionId,
        toPeerId: String(peerBId),
        type: 'ice-candidate',
        data: { candidate: `candidate:b-${i}` },
        editKey: EDIT_KEY,
      })
    }
    // 101st from peerA (even to a third recipient) is rejected
    await expect(
      asPeerA.mutation(api.webrtc.sendSignal, {
        sessionId,
        toPeerId: 'third-peer',
        type: 'ice-candidate',
        data: { candidate: 'candidate:overflow-from' },
        editKey: EDIT_KEY,
      }),
    ).rejects.toThrow('Too many pending signals from sender')
  })

  test('joinP2PSession returns only deduplicated authenticated editor peers within 60s excluding self', async () => {
    const { t, ownerId, peerAId, peerBId, sessionId, asOwner } = await seedWebRTC()
    const now = Date.now()

    await t.run(async (ctx) => {
      const insertPresence = (userId: Id<'users'> | undefined, guestId: string | undefined, lastSeen: number) =>
        ctx.db.insert('userPresence', {
          sessionId,
          userId,
          guestId,
          userColor: '#000',
          userName: 'u',
          cursorX: 0,
          cursorY: 0,
          isDrawing: false,
          currentTool: 'brush',
          lastSeen,
        })

      // Self -> excluded
      await insertPresence(ownerId, undefined, now - 5_000)
      // Duplicate active authenticated peerA -> returned once (45s ago is within 60s)
      await insertPresence(peerAId, undefined, now - 45_000)
      await insertPresence(peerAId, undefined, now - 10_000)
      // Stale authenticated peerB (65s ago) -> excluded
      await insertPresence(peerBId, undefined, now - 65_000)
      // Active anonymous guest -> excluded
      await insertPresence(undefined, 'anon-guest-1', now - 1_000)
    })

    const joined = await asOwner.mutation(api.webrtc.joinP2PSession, { sessionId })
    expect(joined).toEqual({ peers: [String(peerAId)], mode: 'mesh' })
  })

  test('getSignals filters out signals older than 60s, ignores legacy {} rows, and caps at 50', async () => {
    const { t, ownerId, peerAId, sessionId, asOwner } = await seedWebRTC()
    const now = Date.now()

    await t.run(async (ctx) => {
      // Stale signal (older than 60s) -> filtered out
      await ctx.db.insert('webrtcSignals', {
        sessionId,
        fromPeerId: String(peerAId),
        toPeerId: String(ownerId),
        type: 'offer',
        data: { type: 'offer', sdp: 'stale' },
        timestamp: now - 61_000,
      })
      // Legacy empty-object row -> safely ignored
      await ctx.db.insert('webrtcSignals', {
        sessionId,
        fromPeerId: String(peerAId),
        toPeerId: String(ownerId),
        type: 'offer',
        data: {},
        timestamp: now - 1_000,
      })
      // 60 fresh signals -> capped at 50
      for (let i = 0; i < MAX_GET_SIGNALS + 10; i++) {
        await ctx.db.insert('webrtcSignals', {
          sessionId,
          fromPeerId: String(peerAId),
          toPeerId: String(ownerId),
          type: 'ice-candidate',
          data: { candidate: `fresh-${i}` },
          timestamp: now - 1_000 + i,
        })
      }
    })

    const signals = await asOwner.query(api.webrtc.getSignals, { sessionId })
    expect(signals.length).toBeGreaterThanOrEqual(MAX_GET_SIGNALS - 1)
    expect(signals.length).toBeLessThanOrEqual(MAX_GET_SIGNALS)
    expect(signals.every((s) => 'candidate' in s.data && s.data.candidate.startsWith('fresh-'))).toBe(
      true,
    )
  })

  test('deleteSignals rejects > 100 IDs and leaveP2PSession drains > 200 signals via reschedule', async () => {
    vi.useFakeTimers()
    const { t, ownerId, peerAId, sessionId, asOwner } = await seedWebRTC()

    const signalIds: Id<'webrtcSignals'>[] = await t.run(async (ctx) => {
      const created: Id<'webrtcSignals'>[] = []
      const now = Date.now()
      for (let i = 0; i < 230; i++) {
        created.push(
          await ctx.db.insert('webrtcSignals', {
            sessionId,
            fromPeerId: String(peerAId),
            toPeerId: String(ownerId),
            type: 'ice-candidate',
            data: { candidate: `c-${i}` },
            timestamp: now,
          }),
        )
      }
      return created
    })

    await expect(
      asOwner.mutation(api.webrtc.deleteSignals, {
        sessionId,
        signalIds: signalIds.slice(0, MAX_DELETE_SIGNAL_IDS + 1),
      }),
    ).rejects.toThrow(`At most ${MAX_DELETE_SIGNAL_IDS} signal IDs`)

    // leaveP2PSession deletes the first batch (200) and schedules cleanupPeerSignals for the rest
    await asOwner.mutation(api.webrtc.leaveP2PSession, { sessionId })
    const afterFirst = await t.run((ctx) => ctx.db.query('webrtcSignals').collect())
    expect(afterFirst).toHaveLength(30)

    await t.finishAllScheduledFunctions(vi.runAllTimers)
    const afterDrain = await t.run((ctx) => ctx.db.query('webrtcSignals').collect())
    expect(afterDrain).toHaveLength(0)

    // Verify cleanupPeerSignals internal mutation is callable and idempotent
    await t.mutation(internal.webrtc.cleanupPeerSignals, {
      sessionId,
      peerId: String(ownerId),
    })
  })
})
