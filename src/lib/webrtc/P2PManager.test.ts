import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ConvexReactClient } from 'convex/react'
import type { Id } from '../../../convex/_generated/dataModel'
import { P2PManager } from './P2PManager'

describe('P2PManager lifecycle safety', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test('does not start signal polling when destroyed while joinP2PSession is in flight', async () => {
    let resolveJoin!: (value: { peers: string[]; mode: 'mesh' }) => void
    const joinPromise = new Promise<{ peers: string[]; mode: 'mesh' }>((resolve) => {
      resolveJoin = resolve
    })

    const mutation = vi.fn((_fn: unknown, args: Record<string, unknown>) => {
      if ('peerId' in args && mutation.mock.calls.length === 1) {
        return joinPromise
      }
      return Promise.resolve(undefined)
    })
    const query = vi.fn(async () => [])

    const convexClient = { mutation, query } as unknown as ConvexReactClient
    const onModeChanged = vi.fn()

    const manager = new P2PManager({
      sessionId: 'session_1' as Id<'paintingSessions'>,
      peerId: 'user_1',
      convexClient,
      onModeChanged,
    })

    const initPromise = manager.init()
    await manager.destroy()

    resolveJoin({ peers: [], mode: 'mesh' })
    await initPromise

    await vi.advanceTimersByTimeAsync(5000)

    expect(onModeChanged).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
  })

  test('destroy is idempotent and clears signal polling interval', async () => {
    const mutation = vi.fn(async () => ({ peers: [], mode: 'mesh' as const }))
    const query = vi.fn(async () => [])
    const convexClient = { mutation, query } as unknown as ConvexReactClient

    const manager = new P2PManager({
      sessionId: 'session_2' as Id<'paintingSessions'>,
      peerId: 'user_2',
      convexClient,
    })

    await manager.init()
    await vi.advanceTimersByTimeAsync(1000)
    expect(query).toHaveBeenCalledTimes(1)

    await manager.destroy()
    await manager.destroy() // idempotent second call should not call leaveP2PSession twice

    await vi.advanceTimersByTimeAsync(5000)
    expect(query).toHaveBeenCalledTimes(1)
    // 1 joinP2PSession + 1 leaveP2PSession
    expect(mutation).toHaveBeenCalledTimes(2)
  })
})

// Minimal fake data channel / peer wiring for exercising P2PManager's
// per-channel handlers without WebRTC.
interface FakeChannel {
  binaryType?: string
  readyState: 'open' | 'closed'
  send: ReturnType<typeof vi.fn>
  close: () => void
  onopen?: (() => void) | null
  onclose?: (() => void) | null
  onmessage?: ((event: { data: unknown }) => void) | null
  onerror?: ((error: unknown) => void) | null
}

function makeManager(overrides: Partial<ConstructorParameters<typeof P2PManager>[0]> = {}) {
  const mutation = vi.fn(async () => ({ peers: [], mode: 'mesh' as const }))
  const query = vi.fn(async () => [])
  const convexClient = { mutation, query } as unknown as ConvexReactClient
  const manager = new P2PManager({
    sessionId: 'session_3' as Id<'paintingSessions'>,
    peerId: 'me',
    convexClient,
    ...overrides,
  })
  return manager
}

/** Attach a fake open channel for `peerId` through the manager's own setup. */
function attachPeer(manager: P2PManager, peerId: string): FakeChannel {
  const channel: FakeChannel = {
    readyState: 'open',
    send: vi.fn(),
    close: () => {
      channel.readyState = 'closed'
    },
  }
  const peerConn = {
    peerId,
    connection: { close: vi.fn() },
    isConnected: false,
  }
  const internals = manager as unknown as {
    peers: Map<string, unknown>
    setupDataChannel: (channel: FakeChannel, peerConn: unknown) => void
  }
  internals.peers.set(peerId, peerConn)
  internals.setupDataChannel(channel, peerConn)
  channel.onopen?.()
  return channel
}

describe('P2PManager cursor throttling', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test('sends at most ~30 Hz and always delivers the latest cursor on the trailing edge', async () => {
    const manager = makeManager()
    const channel = attachPeer(manager, 'peer_a')

    // Leading send goes out immediately
    manager.sendCursorPacket({ t: 'cu', x: 0.1, y: 0.1, drawing: false })
    expect(channel.send).toHaveBeenCalledTimes(1)

    // A burst inside the 33 ms window is coalesced
    for (let i = 2; i <= 10; i++) {
      vi.setSystemTime(1_000_000 + i)
      manager.sendCursorPacket({ t: 'cu', x: i / 100, y: i / 100, drawing: i === 10 })
    }
    expect(channel.send).toHaveBeenCalledTimes(1)

    // Trailing send carries the last position and drawing flag
    await vi.advanceTimersByTimeAsync(40)
    expect(channel.send).toHaveBeenCalledTimes(2)
    const sentBytes = channel.send.mock.calls[1][0] as ArrayBuffer
    const { decodeP2PPacket } = await import('./encoding')
    expect(decodeP2PPacket(sentBytes)).toMatchObject({ t: 'cu', drawing: true })

    // 1 s of 120 Hz pointer moves -> roughly 30 sends, never 120
    channel.send.mockClear()
    for (let ms = 0; ms < 1000; ms += 8) {
      manager.sendCursorPacket({ t: 'cu', x: 0.5, y: ms / 1000, drawing: false })
      await vi.advanceTimersByTimeAsync(8)
    }
    expect(channel.send.mock.calls.length).toBeGreaterThan(20)
    expect(channel.send.mock.calls.length).toBeLessThanOrEqual(32)

    await manager.destroy()
  })

  test('destroy cancels a pending trailing cursor send', async () => {
    const manager = makeManager()
    const channel = attachPeer(manager, 'peer_a')
    manager.sendCursorPacket({ t: 'cu', x: 0.1, y: 0.1, drawing: false })
    manager.sendCursorPacket({ t: 'cu', x: 0.2, y: 0.2, drawing: true })
    expect(channel.send).toHaveBeenCalledTimes(1)

    await manager.destroy()
    await vi.advanceTimersByTimeAsync(100)
    expect(channel.send).toHaveBeenCalledTimes(1)
  })
})

describe('P2PManager after destroy', () => {
  test('a late data-channel onclose/onmessage never reaches the callbacks', async () => {
    const onPeerConnected = vi.fn()
    const onPeerDisconnected = vi.fn()
    const onPacketReceived = vi.fn()
    const manager = makeManager({ onPeerConnected, onPeerDisconnected, onPacketReceived })
    const channel = attachPeer(manager, 'peer_a')
    expect(onPeerConnected).toHaveBeenCalledWith('peer_a')

    await manager.destroy()
    // Browsers fire onclose asynchronously after close(); simulate it late.
    channel.onclose?.()
    channel.onmessage?.({ data: new ArrayBuffer(8) })
    channel.onopen?.()

    expect(onPeerDisconnected).not.toHaveBeenCalled()
    expect(onPacketReceived).not.toHaveBeenCalled()
    expect(onPeerConnected).toHaveBeenCalledTimes(1)
  })
})

describe('P2PManager signal retry (watchQuery mode)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function makeWatchManager() {
    const signals = [{ id: 'sig_1', fromPeerId: 'peer', type: 'answer' as const, data: {} }]
    let current: unknown = signals
    let throwOnRead = false
    const watch = {
      localQueryResult: vi.fn(() => {
        if (throwOnRead) throw new Error('unauthorized')
        return current
      }),
      onUpdate: vi.fn(() => () => {}),
    }
    let deleteFailures = 1
    const mutation = vi.fn(async (_fn: unknown, args: Record<string, unknown>) => {
      if ('signalIds' in args) {
        if (deleteFailures-- > 0) throw new Error('network blip')
        current = []
        return null
      }
      return { peers: [], mode: 'mesh' as const }
    })
    const convexClient = {
      mutation,
      query: vi.fn(async () => []),
      watchQuery: vi.fn(() => watch),
    } as unknown as ConvexReactClient
    const manager = new P2PManager({
      sessionId: 'session_r' as Id<'paintingSessions'>,
      peerId: 'me',
      convexClient,
    })
    const handleSignal = vi.fn(async () => {})
    ;(manager as unknown as { handleSignal: typeof handleSignal }).handleSignal = handleSignal
    return {
      manager,
      mutation,
      handleSignal,
      watch,
      setThrowOnRead: (v: boolean) => {
        throwOnRead = v
      },
    }
  }

  const deleteCalls = (mutation: ReturnType<typeof vi.fn>) =>
    mutation.mock.calls.filter(([, args]) => 'signalIds' in (args as object))

  test('a failed delete is retried without re-applying the signal', async () => {
    const { manager, mutation, handleSignal } = makeWatchManager()
    await manager.init()
    await vi.advanceTimersByTimeAsync(0)
    expect(handleSignal).toHaveBeenCalledTimes(1)
    expect(deleteCalls(mutation)).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(deleteCalls(mutation)).toHaveLength(2)
    expect(handleSignal).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(5000)
    expect(deleteCalls(mutation)).toHaveLength(2)
    await manager.destroy()
  })

  test('a query error inside the subscription callback is caught', async () => {
    const { manager, watch, setThrowOnRead } = makeWatchManager()
    await manager.init()
    const onUpdate = (watch.onUpdate.mock.calls[0] as unknown as [() => void])[0]
    expect(onUpdate).toBeTypeOf('function')

    setThrowOnRead(true)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const readsBefore = watch.localQueryResult.mock.calls.length
    expect(() => onUpdate()).not.toThrow()
    expect(watch.localQueryResult.mock.calls.length).toBe(readsBefore + 1)
    expect(errorSpy).toHaveBeenCalledWith('Signal subscription error:', expect.any(Error))
    errorSpy.mockRestore()
    await manager.destroy()
  })

  test('caps deleteSignals retries with exponential backoff', async () => {
    const signals = [{ id: 'sig_cap', fromPeerId: 'peer', type: 'answer' as const, data: {} }]
    const watch = {
      localQueryResult: vi.fn(() => signals),
      onUpdate: vi.fn(() => () => {}),
    }
    const mutation = vi.fn(async (_fn: unknown, args: Record<string, unknown>) => {
      if ('signalIds' in args) {
        throw new Error('persistent delete failure')
      }
      return { peers: [], mode: 'mesh' as const }
    })
    const convexClient = {
      mutation,
      query: vi.fn(async () => []),
      watchQuery: vi.fn(() => watch),
    } as unknown as ConvexReactClient
    const manager = new P2PManager({
      sessionId: 'session_cap' as Id<'paintingSessions'>,
      peerId: 'me',
      convexClient,
    })
    const handleSignal = vi.fn(async () => {})
    ;(manager as unknown as { handleSignal: typeof handleSignal }).handleSignal = handleSignal
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await manager.init()
    await vi.advanceTimersByTimeAsync(0)
    expect(deleteCalls(mutation)).toHaveLength(1)

    // Backoff schedule: 1s, 2s, 4s, 8s -> 5 total attempts, then stops
    await vi.advanceTimersByTimeAsync(999)
    expect(deleteCalls(mutation)).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(deleteCalls(mutation)).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(1999)
    expect(deleteCalls(mutation)).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(deleteCalls(mutation)).toHaveLength(3)

    await vi.advanceTimersByTimeAsync(4000)
    expect(deleteCalls(mutation)).toHaveLength(4)

    await vi.advanceTimersByTimeAsync(8000)
    expect(deleteCalls(mutation)).toHaveLength(5)

    // No further retries after hitting cap
    await vi.advanceTimersByTimeAsync(60_000)
    expect(deleteCalls(mutation)).toHaveLength(5)
    expect(handleSignal).toHaveBeenCalledTimes(1)

    errorSpy.mockRestore()
    await manager.destroy()
  })
})

describe('P2PManager hardening: binaryType, disconnectPeer, Perfect Negotiation & ICE buffering', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  test('sets channel.binaryType to arraybuffer and guards connectedPeers on disconnect/close', async () => {
    const onPeerDisconnected = vi.fn()
    const manager = makeManager({ onPeerDisconnected })
    const channel = attachPeer(manager, 'peer_a')

    expect(channel.binaryType).toBe('arraybuffer')
    expect(manager.getMetrics().connectedPeers).toBe(1)

    // Closing an already-unconnected channel never decrements below zero
    manager.disconnectPeer('peer_a')
    expect(manager.getMetrics().connectedPeers).toBe(0)
    expect(onPeerDisconnected).toHaveBeenCalledTimes(1)
    expect(onPeerDisconnected).toHaveBeenCalledWith('peer_a')

    // Second disconnect is a no-op
    manager.disconnectPeer('peer_a')
    expect(manager.getMetrics().connectedPeers).toBe(0)
    expect(onPeerDisconnected).toHaveBeenCalledTimes(1)

    await manager.destroy()
  })

  test('buffers early ICE candidates until remoteDescription is set and resolves glare via Perfect Negotiation', async () => {
    class FakeRTCPeerConnection {
      signalingState: RTCSignalingState = 'stable'
      connectionState: RTCPeerConnectionState = 'new'
      iceConnectionState: RTCIceConnectionState = 'new'
      remoteDescription: RTCSessionDescriptionInit | null = null
      localDescription: RTCSessionDescriptionInit | null = null
      onicecandidate: ((e: { candidate: RTCIceCandidate | null }) => void) | null = null
      ondatachannel: ((e: { channel: FakeChannel }) => void) | null = null
      onconnectionstatechange: (() => void) | null = null
      oniceconnectionstatechange: (() => void) | null = null
      addedCandidates: unknown[] = []
      setLocalCalls: unknown[] = []

      createDataChannel = vi.fn(() => ({
        readyState: 'open' as const,
        send: vi.fn(),
        close: vi.fn(),
      }))
      createOffer = vi.fn(async () => ({ type: 'offer' as const, sdp: 'v=0-offer' }))
      createAnswer = vi.fn(async () => ({ type: 'answer' as const, sdp: 'v=0-answer' }))
      setLocalDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => {
        this.setLocalCalls.push(desc)
        if (desc.type === 'rollback') {
          this.signalingState = 'stable'
          this.localDescription = null
        } else if (desc.type === 'offer') {
          this.signalingState = 'have-local-offer'
          this.localDescription = desc
        } else {
          this.signalingState = 'stable'
          this.localDescription = desc
        }
      })
      setRemoteDescription = vi.fn(async (desc: RTCSessionDescriptionInit) => {
        this.remoteDescription = desc
        if (desc.type === 'offer') {
          this.signalingState = 'have-remote-offer'
        } else {
          this.signalingState = 'stable'
        }
      })
      addIceCandidate = vi.fn(async (c: unknown) => {
        this.addedCandidates.push(c)
      })
      close = vi.fn()
    }

    const createdPCs: FakeRTCPeerConnection[] = []
    let nextCreateOffer: (() => Promise<{ type: 'offer'; sdp: string }>) | null = null
    vi.stubGlobal(
      'RTCPeerConnection',
      class extends FakeRTCPeerConnection {
        constructor() {
          super()
          if (nextCreateOffer) {
            this.createOffer = vi.fn(nextCreateOffer)
            nextCreateOffer = null
          }
          createdPCs.push(this)
        }
      },
    )

    // Polite peer ('peer_a' < 'peer_z'): buffers early ICE, rolls back glare offer, flushes ICE
    const sentSignals: Array<Record<string, unknown>> = []
    const mutation = vi.fn(async (_fn: unknown, args: Record<string, unknown>) => {
      if ('toPeerId' in args) sentSignals.push(args)
      return { peers: [], mode: 'mesh' as const }
    })
    const convexClient = {
      mutation,
      query: vi.fn(async () => []),
    } as unknown as ConvexReactClient

    const politeManager = new P2PManager({
      sessionId: 'session_pn' as Id<'paintingSessions'>,
      peerId: 'peer_a',
      convexClient,
    })

    const internals = politeManager as unknown as {
      handleSignal: (s: {
        id: Id<'webrtcSignals'>
        fromPeerId: string
        type: 'offer' | 'answer' | 'ice-candidate'
        data: unknown
      }) => Promise<void>
      connectToPeer: (id: string) => Promise<void>
      peers: Map<string, { connection: FakeRTCPeerConnection }>
    }

    // Early ICE candidate arrives BEFORE offer / PC creation
    await internals.handleSignal({
      id: 'sig_ice_1' as Id<'webrtcSignals'>,
      fromPeerId: 'peer_z',
      type: 'ice-candidate',
      data: { candidate: 'candidate:early-1', sdpMid: '0', sdpMLineIndex: 0 },
    })
    expect(createdPCs).toHaveLength(0)

    // Polite peer starts an outgoing offer -> enters have-local-offer
    await internals.connectToPeer('peer_z')
    expect(createdPCs).toHaveLength(1)
    const pc = createdPCs[0]
    expect(pc.signalingState).toBe('have-local-offer')
    expect(pc.addedCandidates).toHaveLength(0)

    // Glare: impolite peer_z sends an offer simultaneously -> polite peer_a rolls back & answers
    await internals.handleSignal({
      id: 'sig_offer_z' as Id<'webrtcSignals'>,
      fromPeerId: 'peer_z',
      type: 'offer',
      data: { type: 'offer', sdp: 'v=0-remote-offer' },
    })

    expect(pc.setLocalCalls).toContainEqual({ type: 'rollback' })
    expect(pc.remoteDescription).toEqual({ type: 'offer', sdp: 'v=0-remote-offer' })
    expect(pc.addedCandidates).toHaveLength(1)
    expect(sentSignals.some((s) => s.type === 'answer' && s.toPeerId === 'peer_z')).toBe(true)

    // Connection failure evicts peer so a subsequent reconnect can create a fresh PC
    pc.connectionState = 'failed'
    pc.onconnectionstatechange?.()
    expect(internals.peers.has('peer_z')).toBe(false)

    // Impolite peer ('peer_z' > 'peer_a') ignores colliding offer instead of rolling back
    const impoliteManager = new P2PManager({
      sessionId: 'session_pn2' as Id<'paintingSessions'>,
      peerId: 'peer_z',
      convexClient,
    })
    const impoliteInternals = impoliteManager as unknown as typeof internals
    await impoliteInternals.connectToPeer('peer_a')
    const impolitePc = createdPCs[1]
    await impoliteInternals.handleSignal({
      id: 'sig_offer_a' as Id<'webrtcSignals'>,
      fromPeerId: 'peer_a',
      type: 'offer',
      data: { type: 'offer', sdp: 'v=0-colliding-offer' },
    })
    expect(impolitePc.setLocalCalls).not.toContainEqual({ type: 'rollback' })
    expect(impolitePc.remoteDescription).toBeNull()

    // While ignoring the colliding offer, stray ICE candidates for that offer are dropped
    await impoliteInternals.handleSignal({
      id: 'sig_ice_ignored' as Id<'webrtcSignals'>,
      fromPeerId: 'peer_a',
      type: 'ice-candidate',
      data: { candidate: 'candidate:ignored-glare', sdpMid: '0', sdpMLineIndex: 0 },
    })
    expect(impolitePc.addedCandidates).toHaveLength(0)

    // Once the polite peer rolls back and answers our offer, ignoreOffer clears and ICE candidates flow
    await impoliteInternals.handleSignal({
      id: 'sig_answer_a' as Id<'webrtcSignals'>,
      fromPeerId: 'peer_a',
      type: 'answer',
      data: { type: 'answer', sdp: 'v=0-polite-answer' },
    })
    expect(impolitePc.remoteDescription).toEqual({ type: 'answer', sdp: 'v=0-polite-answer' })

    await impoliteInternals.handleSignal({
      id: 'sig_ice_after_answer' as Id<'webrtcSignals'>,
      fromPeerId: 'peer_a',
      type: 'ice-candidate',
      data: { candidate: 'candidate:post-answer', sdpMid: '0', sdpMLineIndex: 0 },
    })
    expect(impolitePc.addedCandidates).toHaveLength(1)

    // Glare arriving WHILE polite peer's createOffer() is suspended does not send a stale offer
    let resolveDelayedOffer!: (desc: { type: 'offer'; sdp: string }) => void
    const delayedOfferPromise = new Promise<{ type: 'offer'; sdp: string }>((resolve) => {
      resolveDelayedOffer = resolve
    })
    const glareManager = new P2PManager({
      sessionId: 'session_glare_race' as Id<'paintingSessions'>,
      peerId: 'peer_a',
      convexClient,
    })
    const glareInternals = glareManager as unknown as typeof internals
    const prevSentCount = sentSignals.length
    nextCreateOffer = () => delayedOfferPromise
    const connectPromise = glareInternals.connectToPeer('peer_z')
    await glareInternals.handleSignal({
      id: 'sig_glare_during_create' as Id<'webrtcSignals'>,
      fromPeerId: 'peer_z',
      type: 'offer',
      data: { type: 'offer', sdp: 'v=0-remote-wins' },
    })
    resolveDelayedOffer({ type: 'offer', sdp: 'v=0-stale-local-offer' })
    await connectPromise
    const raceSignals = sentSignals.slice(prevSentCount)
    expect(raceSignals.some((s) => s.type === 'answer')).toBe(true)
    expect(raceSignals.some((s) => s.type === 'offer')).toBe(false)

    await glareManager.destroy()
    await politeManager.destroy()
    await impoliteManager.destroy()
  })
})
