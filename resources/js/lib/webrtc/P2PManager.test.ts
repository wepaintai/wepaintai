import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Id } from '../types'
import { P2PManager, type SignalingClient, type SignalRecord } from './P2PManager'

function makeSignaling(overrides: Partial<SignalingClient> = {}): {
  signaling: SignalingClient
  joinSession: ReturnType<typeof vi.fn>
  sendSignal: ReturnType<typeof vi.fn>
  getSignals: ReturnType<typeof vi.fn>
  deleteSignals: ReturnType<typeof vi.fn>
  leaveSession: ReturnType<typeof vi.fn>
} {
  const joinSession = vi.fn(async () => ({ peers: [] as string[], mode: 'mesh' as const }))
  const sendSignal = vi.fn(async () => undefined)
  const getSignals = vi.fn(async () => [] as SignalRecord[])
  const deleteSignals = vi.fn(async () => undefined)
  const leaveSession = vi.fn(async () => undefined)
  const signaling: SignalingClient = {
    joinSession,
    sendSignal,
    getSignals,
    deleteSignals,
    leaveSession,
    ...overrides,
  }
  return { signaling, joinSession, sendSignal, getSignals, deleteSignals, leaveSession }
}

describe('P2PManager lifecycle safety', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test('does not start signal polling when destroyed while joinSession is in flight', async () => {
    let resolveJoin!: (value: { peers: string[]; mode: 'mesh' }) => void
    const joinPromise = new Promise<{ peers: string[]; mode: 'mesh' }>((resolve) => {
      resolveJoin = resolve
    })

    const { signaling, getSignals } = makeSignaling({
      joinSession: vi.fn(() => joinPromise),
    })
    const onModeChanged = vi.fn()

    const manager = new P2PManager({
      sessionId: 'session_1' as Id<'paintingSessions'>,
      peerId: 'user_1',
      signalingClient: signaling,
      onModeChanged,
    })

    const initPromise = manager.init()
    await manager.destroy()

    resolveJoin({ peers: [], mode: 'mesh' })
    await initPromise

    await vi.advanceTimersByTimeAsync(5000)

    expect(onModeChanged).not.toHaveBeenCalled()
    expect(getSignals).not.toHaveBeenCalled()
  })

  test('destroy is idempotent and clears signal polling interval', async () => {
    const { signaling, joinSession, getSignals, leaveSession } = makeSignaling()

    const manager = new P2PManager({
      sessionId: 'session_2' as Id<'paintingSessions'>,
      peerId: 'user_2',
      signalingClient: signaling,
    })

    await manager.init()
    await vi.advanceTimersByTimeAsync(2000)
    expect(getSignals).toHaveBeenCalledTimes(1)

    await manager.destroy()
    await manager.destroy()

    await vi.advanceTimersByTimeAsync(5000)
    expect(getSignals).toHaveBeenCalledTimes(1)
    expect(joinSession).toHaveBeenCalledTimes(1)
    expect(leaveSession).toHaveBeenCalledTimes(1)
  })
})

interface FakeChannel {
  readyState: 'open' | 'closed'
  send: ReturnType<typeof vi.fn>
  close: () => void
  onopen?: () => void
  onclose?: () => void
  onmessage?: (event: { data: unknown }) => void
  onerror?: (error: unknown) => void
}

function makeManager(overrides: Partial<ConstructorParameters<typeof P2PManager>[0]> = {}) {
  const { signaling } = makeSignaling()
  return new P2PManager({
    sessionId: 'session_3' as Id<'paintingSessions'>,
    peerId: 'me',
    signalingClient: signaling,
    ...overrides,
  })
}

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

    manager.sendCursorPacket({ t: 'cu', x: 0.1, y: 0.1, drawing: false })
    expect(channel.send).toHaveBeenCalledTimes(1)

    for (let i = 2; i <= 10; i++) {
      vi.setSystemTime(1_000_000 + i)
      manager.sendCursorPacket({ t: 'cu', x: i / 100, y: i / 100, drawing: i === 10 })
    }
    expect(channel.send).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(40)
    expect(channel.send).toHaveBeenCalledTimes(2)
    const sentBytes = channel.send.mock.calls[1][0] as ArrayBuffer
    const { decodeP2PPacket } = await import('./encoding')
    expect(decodeP2PPacket(sentBytes)).toMatchObject({ t: 'cu', drawing: true })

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
    channel.onclose?.()
    channel.onmessage?.({ data: new ArrayBuffer(8) })
    channel.onopen?.()

    expect(onPeerDisconnected).not.toHaveBeenCalled()
    expect(onPacketReceived).not.toHaveBeenCalled()
    expect(onPeerConnected).toHaveBeenCalledTimes(1)
  })
})

describe('P2PManager signal retry (subscription mode)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function makeSubscribedManager() {
    let current: SignalRecord[] = [
      { id: 'sig_1' as Id<'webrtcSignals'>, fromPeerId: 'peer', type: 'answer', data: {} },
    ]
    let throwOnRead = false
    let deleteFailures = 1
    let triggerUpdate: (() => void) | null = null

    const getSignals = vi.fn(async () => {
      if (throwOnRead) throw new Error('unauthorized')
      return current
    })
    const deleteSignals = vi.fn(async () => {
      if (deleteFailures-- > 0) throw new Error('network blip')
      current = []
    })
    const subscribeSignals = vi.fn((_sessionId: Id<'paintingSessions'>, cb: () => void) => {
      triggerUpdate = cb
      return () => {
        triggerUpdate = null
      }
    })

    const { signaling } = makeSignaling({
      getSignals,
      deleteSignals,
      subscribeSignals,
    })

    const manager = new P2PManager({
      sessionId: 'session_r' as Id<'paintingSessions'>,
      peerId: 'me',
      signalingClient: signaling,
    })
    const handleSignal = vi.fn(async () => {})
    ;(manager as unknown as { handleSignal: typeof handleSignal }).handleSignal = handleSignal
    return {
      manager,
      getSignals,
      deleteSignals,
      handleSignal,
      triggerUpdate: () => triggerUpdate?.(),
      setThrowOnRead: (v: boolean) => {
        throwOnRead = v
      },
    }
  }

  test('a failed delete is retried without re-applying the signal', async () => {
    const { manager, deleteSignals, handleSignal } = makeSubscribedManager()
    await manager.init()
    await vi.advanceTimersByTimeAsync(0)
    expect(handleSignal).toHaveBeenCalledTimes(1)
    expect(deleteSignals).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1000)
    expect(deleteSignals).toHaveBeenCalledTimes(2)
    expect(handleSignal).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(5000)
    expect(deleteSignals).toHaveBeenCalledTimes(2)
    await manager.destroy()
  })

  test('a signal read error inside the subscription callback is caught', async () => {
    const { manager, getSignals, triggerUpdate, setThrowOnRead } = makeSubscribedManager()
    await manager.init()
    await vi.advanceTimersByTimeAsync(0)

    setThrowOnRead(true)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const readsBefore = getSignals.mock.calls.length
    triggerUpdate()
    await vi.advanceTimersByTimeAsync(0)
    expect(getSignals.mock.calls.length).toBeGreaterThan(readsBefore)
    expect(errorSpy).toHaveBeenCalled()
    errorSpy.mockRestore()
    await manager.destroy()
  })
})
