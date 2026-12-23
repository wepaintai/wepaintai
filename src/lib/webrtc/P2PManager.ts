import type { ConvexReactClient } from "convex/react";
import { api } from "../../../convex/_generated/api";
import { Id } from "../../../convex/_generated/dataModel";
import type {
  P2PConfig,
  PeerConnection,
  ConnectionMode,
  P2PMetrics,
  PreviewPacket,
  CursorPacket,
  P2PPacket,
} from './types';
import { loadConfig } from './config';
import { encodePreviewPacket, decodeP2PPacket, encodeCursorPacket } from './encoding';
import { p2pLogger } from '../p2p-logger';

export interface P2PManagerOptions {
  sessionId: Id<"paintingSessions">;
  peerId: string;
  guestKey?: string; // Session guest-owner key for authorization on private sessions
  editKey?: string; // Collaboration edit-link key (separate secret from the guest owner key)
  convexClient: ConvexReactClient;
  onPacketReceived?: (peerId: string, packet: P2PPacket) => void;
  onPeerConnected?: (peerId: string) => void;
  onPeerDisconnected?: (peerId: string) => void;
  onModeChanged?: (mode: ConnectionMode) => void;
  /**
   * Minimum interval between outgoing cursor packets (default ~30 Hz). Extra
   * cursor moves inside the window are coalesced into one trailing send that
   * carries the latest position and drawing flag.
   */
  cursorSendIntervalMs?: number;
}

type SdpSignalData = {
  type: 'offer' | 'answer';
  sdp: string;
};

type IceCandidateSignalData = {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
};

type SignalData = SdpSignalData | IceCandidateSignalData;

interface SignalingMessage {
  id: Id<"webrtcSignals">;
  fromPeerId: string;
  type: 'offer' | 'answer' | 'ice-candidate';
  data: unknown;
}

function isSdpSignalData(data: unknown): data is SdpSignalData {
  if (!data || typeof data !== 'object') return false;
  const record = data as Record<string, unknown>;
  return (
    (record.type === 'offer' || record.type === 'answer') &&
    typeof record.sdp === 'string'
  );
}

function isIceCandidateSignalData(data: unknown): data is IceCandidateSignalData {
  if (!data || typeof data !== 'object') return false;
  const record = data as Record<string, unknown>;
  return typeof record.candidate === 'string';
}

function debugLog(...args: unknown[]): void {
  if (import.meta.env.DEV) {
    console.log(...args);
  }
}

export const DEFAULT_CURSOR_SEND_INTERVAL_MS = 33;
/** Base delay before re-reading signals after a handling or delete failure. */
const SIGNAL_RETRY_MS = 1000;
/** Attempts before a signal that keeps failing to apply is dropped. */
const MAX_SIGNAL_ATTEMPTS = 5;
/** Maximum consecutive deleteSignals retries (with exponential backoff) before giving up. */
const MAX_DELETE_ATTEMPTS = 5;
/** Maximum signal IDs sent in a single deleteSignals mutation (matches backend cap). */
const DELETE_SIGNALS_BATCH_SIZE = 100;
/** Maximum buffered early ICE candidates per peer before remoteDescription is set. */
const MAX_BUFFERED_ICE_CANDIDATES = 64;
/** Upper bound on remembered handled signal IDs to prevent unbounded growth. */
const MAX_HANDLED_SIGNAL_IDS = 500;

export class P2PManager {
  private config: P2PConfig;
  private peers: Map<string, PeerConnection> = new Map();
  private earlyIceCandidates: Map<string, RTCIceCandidateInit[]> = new Map();
  private mode: ConnectionMode = 'mesh';
  private convexClient: ConvexReactClient;
  private sessionId: Id<"paintingSessions">;
  private peerId: string;
  private guestKey?: string;
  private editKey?: string;
  private pollingInterval: ReturnType<typeof setInterval> | null = null;
  private signalUnsubscribe: (() => void) | null = null;
  private processingSignalIds = new Set<string>();
  private handledSignalIds = new Set<string>();
  private signalFailureCounts = new Map<string, number>();
  private deleteFailureCount = 0;
  private signalRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private recheckSignals: (() => void) | null = null;
  private destroyed = false;
  private cursorSendIntervalMs: number;
  private lastCursorSentAt = Number.NEGATIVE_INFINITY;
  private pendingCursorPacket: CursorPacket | null = null;
  private cursorFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private metrics: P2PMetrics = {
    latency: 0,
    packetsSent: 0,
    packetsReceived: 0,
    bytesTransferred: 0,
    connectedPeers: 0,
  };

  // Callbacks
  private onPacketReceived?: (peerId: string, packet: P2PPacket) => void;
  private onPeerConnected?: (peerId: string) => void;
  private onPeerDisconnected?: (peerId: string) => void;
  private onModeChanged?: (mode: ConnectionMode) => void;

  constructor(options: P2PManagerOptions) {
    this.config = loadConfig();
    this.convexClient = options.convexClient;
    this.sessionId = options.sessionId;
    this.peerId = options.peerId;
    this.guestKey = options.guestKey;
    this.editKey = options.editKey;
    this.onPacketReceived = options.onPacketReceived;
    this.onPeerConnected = options.onPeerConnected;
    this.onPeerDisconnected = options.onPeerDisconnected;
    this.onModeChanged = options.onModeChanged;
    this.cursorSendIntervalMs = options.cursorSendIntervalMs ?? DEFAULT_CURSOR_SEND_INTERVAL_MS;

    debugLog('P2PManager created with peerId:', this.peerId);
  }

  /** Lexicographical tie-breaker for Perfect Negotiation glare resolution. */
  private isPolite(remotePeerId: string): boolean {
    return this.peerId < remotePeerId;
  }

  /**
   * Initialize P2P connections
   */
  async init(): Promise<void> {
    try {
      debugLog('🚀 P2P: Initializing...', { sessionId: this.sessionId, peerId: this.peerId });

      // Join P2P session and get list of peers
      const { peers, mode } = await this.convexClient.mutation(
        api.webrtc.joinP2PSession,
        {
          sessionId: this.sessionId,
          peerId: this.peerId,
          guestKey: this.guestKey,
          editKey: this.editKey,
        }
      );

      debugLog('🔍 P2P: Found peers:', peers.length, 'Mode:', mode);
      if (this.destroyed) {
        return;
      }
      this.mode = mode;
      this.onModeChanged?.(mode);

      // Start watching signaling messages BEFORE connecting to peers so
      // incoming offers/answers/ICE candidates are never missed during setup.
      this.startSignalPolling();

      // Connect to each peer
      for (const peerId of peers) {
        if (this.destroyed) {
          return;
        }
        debugLog('🤝 P2P: Connecting to peer:', peerId);
        await this.connectToPeer(peerId);
      }

      if (this.destroyed) {
        return;
      }

      debugLog('✅ P2P: Initialization complete');
    } catch (error) {
      console.error('❌ P2P: Failed to initialize:', error);
      // No fallback - P2P is required
      throw error;
    }
  }

  /**
   * Create and register a peer connection with Perfect Negotiation handlers,
   * ICE candidate forwarding, incoming data-channel binding, and dead-peer eviction.
   */
  private createPeerConnection(targetPeerId: string): PeerConnection {
    const pc = new RTCPeerConnection({
      iceServers: this.config.iceServers,
    });

    const bufferedCandidates = this.earlyIceCandidates.get(targetPeerId) ?? [];
    this.earlyIceCandidates.delete(targetPeerId);

    const peerConn: PeerConnection = {
      peerId: targetPeerId,
      connection: pc,
      dataChannel: null,
      isConnected: false,
      makingOffer: false,
      ignoreOffer: false,
      pendingIceCandidates: bufferedCandidates,
    };

    this.peers.set(targetPeerId, peerConn);

    // Forward ICE candidates safely (guarded against destroy / eviction)
    pc.onicecandidate = (event) => {
      if (this.destroyed || !event.candidate) return;
      if (this.peers.get(targetPeerId) !== peerConn) return;
      void this.sendSignal(targetPeerId, 'ice-candidate', {
        candidate: event.candidate.candidate,
        sdpMid: event.candidate.sdpMid,
        sdpMLineIndex: event.candidate.sdpMLineIndex,
        usernameFragment: event.candidate.usernameFragment,
      }).catch((error) => {
        if (!this.destroyed) {
          console.error(`Failed to send ICE candidate to ${targetPeerId}:`, error);
        }
      });
    };

    // Always bind ondatachannel on all connections so polite peers receiving
    // an incoming offer after glare rollback still accept the remote channel.
    pc.ondatachannel = (event) => {
      if (this.destroyed) return;
      if (this.peers.get(targetPeerId) !== peerConn) return;
      this.setupDataChannel(event.channel, peerConn);
    };

    // Evict dead/failed peers so page reloads or reconnects can establish a fresh PC.
    const handleStateChange = () => {
      if (this.destroyed) return;
      if (this.peers.get(targetPeerId) !== peerConn) return;
      const connState = pc.connectionState;
      const iceState = pc.iceConnectionState;
      if (
        connState === 'failed' ||
        connState === 'closed' ||
        iceState === 'failed' ||
        iceState === 'closed'
      ) {
        this.evictPeer(targetPeerId, peerConn);
      }
    };
    pc.onconnectionstatechange = handleStateChange;
    pc.oniceconnectionstatechange = handleStateChange;

    return peerConn;
  }

  /**
   * Close and evict a specific peer (e.g. when edit access is revoked or the
   * WebRTC connection fails).
   */
  disconnectPeer(peerId: string): void {
    this.evictPeer(peerId);
  }

  /** Return all tracked peer IDs, including half-open/connecting peer connections. */
  getTrackedPeerIds(): string[] {
    return Array.from(this.peers.keys());
  }

  private evictPeer(peerId: string, expected?: PeerConnection): void {
    this.earlyIceCandidates.delete(peerId);
    const peerConn = this.peers.get(peerId);
    if (!peerConn) return;
    if (expected && peerConn !== expected) return;

    this.peers.delete(peerId);
    const wasConnected = peerConn.isConnected;
    peerConn.isConnected = false;
    if (wasConnected) {
      this.metrics.connectedPeers = Math.max(0, this.metrics.connectedPeers - 1);
    }

    if (peerConn.dataChannel) {
      peerConn.dataChannel.onopen = null;
      peerConn.dataChannel.onclose = null;
      peerConn.dataChannel.onmessage = null;
      peerConn.dataChannel.onerror = null;
      try {
        peerConn.dataChannel.close();
      } catch {
        // Ignore close errors during eviction
      }
      peerConn.dataChannel = null;
    }

    peerConn.connection.onicecandidate = null;
    peerConn.connection.ondatachannel = null;
    peerConn.connection.onconnectionstatechange = null;
    peerConn.connection.oniceconnectionstatechange = null;
    try {
      peerConn.connection.close();
    } catch {
      // Ignore close errors during eviction
    }

    if (wasConnected && !this.destroyed) {
      this.onPeerDisconnected?.(peerId);
    }
  }

  /**
   * Connect to a specific peer
   */
  private async connectToPeer(targetPeerId: string): Promise<void> {
    if (this.peers.has(targetPeerId) || this.destroyed) {
      return; // Already connecting/connected
    }

    const peerConn = this.createPeerConnection(targetPeerId);
    const pc = peerConn.connection;

    // Create data channel
    const dataChannel = pc.createDataChannel('paint-preview', this.config.dataChannelOptions);
    this.setupDataChannel(dataChannel, peerConn);

    // Create offer (makingOffer + negotiationEpoch flag glare collisions during async SDP setup)
    const offerEpoch = (peerConn.negotiationEpoch ?? 0) + 1;
    peerConn.negotiationEpoch = offerEpoch;
    peerConn.makingOffer = true;
    try {
      const offer = await pc.createOffer();
      if (
        this.destroyed ||
        this.peers.get(targetPeerId) !== peerConn ||
        peerConn.negotiationEpoch !== offerEpoch ||
        pc.signalingState !== 'stable' ||
        pc.remoteDescription !== null
      ) {
        return;
      }
      await pc.setLocalDescription(offer);
      if (
        this.destroyed ||
        this.peers.get(targetPeerId) !== peerConn ||
        peerConn.negotiationEpoch !== offerEpoch ||
        (pc.signalingState as RTCSignalingState) !== 'have-local-offer'
      ) {
        return;
      }
      // Serialize offer for Convex
      await this.sendSignal(targetPeerId, 'offer', {
        type: offer.type === 'answer' ? 'answer' : 'offer',
        sdp: offer.sdp ?? '',
      });
    } finally {
      peerConn.makingOffer = false;
    }
  }

  /**
   * Set up data channel event handlers
   */
  private setupDataChannel(channel: RTCDataChannel, peerConn: PeerConnection): void {
    // Firefox and Safari default binaryType to 'blob'; force ArrayBuffer for binary decode.
    channel.binaryType = 'arraybuffer';

    // Detach and close any superseded channel on this peer connection
    if (peerConn.dataChannel && peerConn.dataChannel !== channel) {
      const previous = peerConn.dataChannel;
      previous.onopen = null;
      previous.onclose = null;
      previous.onmessage = null;
      previous.onerror = null;
      try {
        previous.close();
      } catch {
        // Ignore close errors on superseded channel
      }
    }

    peerConn.dataChannel = channel;

    // A destroyed manager must never report peers or packets: its channels
    // close asynchronously after destroy(), and a late onclose would otherwise
    // reach the owner's callbacks (and e.g. drop a peer a newer manager has).
    channel.onopen = () => {
      if (this.destroyed) return;
      if (this.peers.get(peerConn.peerId) !== peerConn) return;
      if (peerConn.dataChannel !== channel) return;
      debugLog('✅ P2P: Data channel opened with peer:', peerConn.peerId);
      if (!peerConn.isConnected) {
        peerConn.isConnected = true;
        this.metrics.connectedPeers++;
        this.onPeerConnected?.(peerConn.peerId);
        p2pLogger.logP2P('peerConnected', { peerId: peerConn.peerId });
      }
    };

    channel.onclose = () => {
      if (this.destroyed) return;
      if (this.peers.get(peerConn.peerId) !== peerConn) return;
      if (peerConn.dataChannel !== channel) return;
      if (peerConn.isConnected) {
        peerConn.isConnected = false;
        this.metrics.connectedPeers = Math.max(0, this.metrics.connectedPeers - 1);
        this.onPeerDisconnected?.(peerConn.peerId);
      }
    };

    channel.onmessage = (event) => {
      if (this.destroyed) return;
      if (this.peers.get(peerConn.peerId) !== peerConn) return;
      this.handleDataChannelMessage(peerConn.peerId, event.data);
    };

    channel.onerror = (error) => {
      if (this.destroyed) return;
      console.error(`Data channel error with peer ${peerConn.peerId}:`, error);
    };
  }

  /**
   * Handle incoming data channel messages
   */
  private handleDataChannelMessage(peerId: string, data: unknown): void {
    if (data instanceof ArrayBuffer) {
      const packet = decodeP2PPacket(data);
      if (packet) {
        this.metrics.packetsReceived++;
        this.metrics.bytesTransferred += data.byteLength;

        if (packet.t === 'pt') {
          p2pLogger.logP2P('receivePacket', { from: peerId, strokeId: packet.id });
        }

        this.onPacketReceived?.(peerId, packet);
      } else if (import.meta.env.DEV) {
        console.error('❌ P2P: Failed to decode packet from', peerId);
      }
    }
  }

  /**
   * Send a signal through Convex
   */
  private async sendSignal(
    toPeerId: string,
    type: 'offer' | 'answer' | 'ice-candidate',
    data: SignalData
  ): Promise<void> {
    if (this.destroyed) return;
    await this.convexClient.mutation(api.webrtc.sendSignal, {
      sessionId: this.sessionId,
      fromPeerId: this.peerId,
      toPeerId,
      type,
      data,
      guestKey: this.guestKey,
      editKey: this.editKey,
    });
  }

  private rememberHandledSignal(id: string): void {
    this.handledSignalIds.add(id);
    while (this.handledSignalIds.size > MAX_HANDLED_SIGNAL_IDS) {
      const oldest = this.handledSignalIds.values().next().value;
      if (oldest === undefined) break;
      this.handledSignalIds.delete(oldest);
    }
  }

  /**
   * Process a batch of signaling messages and delete them once handled.
   * Deduplicates via processingSignalIds so overlapping reactive updates
   * never process the same signal twice. Signals that were handled but whose
   * delete failed are remembered in handledSignalIds so a retry only re-sends
   * the delete instead of re-applying them. Delete retries use capped
   * exponential backoff so persistent errors don't spin indefinitely.
   */
  private async processSignals(signals: SignalingMessage[]): Promise<void> {
    if (this.destroyed || signals.length === 0) return;

    const freshSignals = signals.filter((s) => !this.processingSignalIds.has(s.id));
    if (freshSignals.length === 0) return;

    const hasUnhandled = freshSignals.some((s) => !this.handledSignalIds.has(s.id));
    if (hasUnhandled) {
      // New work arrived: give deleteSignals a fresh retry budget.
      this.deleteFailureCount = 0;
    } else if (this.deleteFailureCount >= MAX_DELETE_ATTEMPTS) {
      // Only previously-handled signals whose deletes exhausted retries remain.
      return;
    }

    for (const s of freshSignals) {
      this.processingSignalIds.add(s.id);
    }

    let retryDelayMs: number | null = null;
    try {
      const doneIds: Id<"webrtcSignals">[] = [];
      for (const signal of freshSignals) {
        if (this.destroyed) {
          return;
        }
        if (this.handledSignalIds.has(signal.id)) {
          doneIds.push(signal.id);
          continue;
        }
        try {
          await this.handleSignal(signal);
          this.rememberHandledSignal(signal.id);
          this.signalFailureCounts.delete(signal.id);
          doneIds.push(signal.id);
        } catch (error) {
          const failures = (this.signalFailureCounts.get(signal.id) ?? 0) + 1;
          console.error(`Signal handling error (attempt ${failures}):`, error);
          if (failures >= MAX_SIGNAL_ATTEMPTS) {
            // Give up on a poisoned signal so it doesn't retry forever.
            this.signalFailureCounts.delete(signal.id);
            this.rememberHandledSignal(signal.id);
            doneIds.push(signal.id);
          } else {
            this.signalFailureCounts.set(signal.id, failures);
            retryDelayMs = retryDelayMs === null ? SIGNAL_RETRY_MS : Math.min(retryDelayMs, SIGNAL_RETRY_MS);
          }
        }
      }

      if (doneIds.length > 0 && !this.destroyed) {
        try {
          for (let i = 0; i < doneIds.length; i += DELETE_SIGNALS_BATCH_SIZE) {
            if (this.destroyed) return;
            const batch = doneIds.slice(i, i + DELETE_SIGNALS_BATCH_SIZE);
            await this.convexClient.mutation(api.webrtc.deleteSignals, {
              signalIds: batch,
              sessionId: this.sessionId,
              peerId: this.peerId,
              guestKey: this.guestKey,
              editKey: this.editKey,
            });
            for (const id of batch) {
              this.handledSignalIds.delete(id);
            }
          }
          this.deleteFailureCount = 0;
        } catch (error) {
          console.error('Signal delete error:', error);
          this.deleteFailureCount += 1;
          if (this.deleteFailureCount < MAX_DELETE_ATTEMPTS) {
            const backoffMs = SIGNAL_RETRY_MS * 2 ** (this.deleteFailureCount - 1);
            retryDelayMs = retryDelayMs === null ? backoffMs : Math.min(retryDelayMs, backoffMs);
          }
        }
      }
    } finally {
      for (const s of freshSignals) {
        this.processingSignalIds.delete(s.id);
      }
      if (retryDelayMs !== null) {
        this.scheduleSignalRecheck(retryDelayMs);
      }
    }
  }

  /** Re-read the current signal set after a failure (watchQuery mode only). */
  private scheduleSignalRecheck(delayMs: number = SIGNAL_RETRY_MS): void {
    if (this.destroyed || !this.recheckSignals || this.signalRetryTimer) return;
    this.signalRetryTimer = setTimeout(() => {
      this.signalRetryTimer = null;
      this.recheckSignals?.();
    }, delayMs);
  }

  /**
   * Subscribe to incoming signaling messages via Convex reactive watchQuery
   * (zero idle polling RPCs), falling back to interval polling only when
   * watchQuery is unavailable (e.g. minimal unit-test mocks).
   */
  private startSignalPolling(): void {
    if (this.destroyed || this.pollingInterval || this.signalUnsubscribe) {
      return;
    }

    const signalArgs = {
      sessionId: this.sessionId,
      peerId: this.peerId,
      guestKey: this.guestKey,
      editKey: this.editKey,
    };

    if (typeof this.convexClient.watchQuery === 'function') {
      const watch = this.convexClient.watchQuery(api.webrtc.getSignals, signalArgs);
      const handleUpdate = () => {
        if (this.destroyed) return;
        let signals: Awaited<ReturnType<typeof watch.localQueryResult>>;
        try {
          signals = watch.localQueryResult();
        } catch (error) {
          // getSignals errored (e.g. access revoked); wait for the next update.
          console.error('Signal subscription error:', error);
          return;
        }
        if (signals && signals.length > 0) {
          void this.processSignals(signals);
        }
      };
      this.recheckSignals = handleUpdate;
      this.signalUnsubscribe = watch.onUpdate(handleUpdate);
      handleUpdate();
      return;
    }

    this.pollingInterval = setInterval(async () => {
      if (this.destroyed) {
        return;
      }
      try {
        const signals = await this.convexClient.query(api.webrtc.getSignals, signalArgs);
        if (this.destroyed) {
          return;
        }
        await this.processSignals(signals);
      } catch (error) {
        console.error('Signal polling error:', error);
      }
    }, 1000);
  }

  private async flushPendingIceCandidates(peerConn: PeerConnection): Promise<void> {
    const pending = peerConn.pendingIceCandidates;
    if (!pending || pending.length === 0) return;
    peerConn.pendingIceCandidates = [];
    for (const candidateInit of pending) {
      if (this.destroyed || this.peers.get(peerConn.peerId) !== peerConn) return;
      try {
        const candidate =
          typeof RTCIceCandidate !== 'undefined'
            ? new RTCIceCandidate(candidateInit)
            : candidateInit;
        await peerConn.connection.addIceCandidate(candidate);
      } catch (error) {
        if (!peerConn.ignoreOffer) {
          console.error(`Failed to add buffered ICE candidate for ${peerConn.peerId}:`, error);
        }
      }
    }
  }

  /**
   * Handle incoming signaling messages using Perfect Negotiation and early
   * ICE candidate buffering.
   */
  private async handleSignal(signal: SignalingMessage): Promise<void> {
    let peerConn = this.peers.get(signal.fromPeerId);

    if (signal.type === 'offer') {
      if (!isSdpSignalData(signal.data)) return;

      // Evict dead connection if the remote peer reloaded before state closed cleanly
      if (
        peerConn &&
        (peerConn.connection.connectionState === 'failed' ||
          peerConn.connection.connectionState === 'closed' ||
          peerConn.connection.iceConnectionState === 'failed' ||
          peerConn.connection.iceConnectionState === 'closed')
      ) {
        this.evictPeer(signal.fromPeerId, peerConn);
        peerConn = undefined;
      }

      if (!peerConn) {
        peerConn = this.createPeerConnection(signal.fromPeerId);
      }

      const pc = peerConn.connection;
      const polite = this.isPolite(signal.fromPeerId);
      const offerCollision = Boolean(peerConn.makingOffer) || pc.signalingState !== 'stable';
      peerConn.ignoreOffer = !polite && offerCollision;

      if (peerConn.ignoreOffer) {
        return;
      }

      // Advance epoch so any suspended connectToPeer() offer aborts instead of
      // overwriting the answer we are about to negotiate.
      peerConn.negotiationEpoch = (peerConn.negotiationEpoch ?? 0) + 1;

      if (offerCollision && pc.signalingState !== 'stable') {
        await pc.setLocalDescription({ type: 'rollback' });
      }

      const desc =
        typeof RTCSessionDescription !== 'undefined'
          ? new RTCSessionDescription(signal.data)
          : signal.data;
      await pc.setRemoteDescription(desc);
      if (this.destroyed || this.peers.get(signal.fromPeerId) !== peerConn) return;

      await this.flushPendingIceCandidates(peerConn);
      if (this.destroyed || this.peers.get(signal.fromPeerId) !== peerConn) return;

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (this.destroyed || this.peers.get(signal.fromPeerId) !== peerConn) return;

      // Serialize answer for Convex
      await this.sendSignal(signal.fromPeerId, 'answer', {
        type: answer.type === 'offer' ? 'offer' : 'answer',
        sdp: answer.sdp ?? '',
      });
    } else if (signal.type === 'answer' && peerConn) {
      if (!isSdpSignalData(signal.data)) return;
      if (peerConn.connection.signalingState !== 'have-local-offer') {
        return;
      }
      // Clear any glare-induced ignoreOffer flag now that our offer was answered
      peerConn.ignoreOffer = false;
      const desc =
        typeof RTCSessionDescription !== 'undefined'
          ? new RTCSessionDescription(signal.data)
          : signal.data;
      await peerConn.connection.setRemoteDescription(desc);
      if (this.destroyed || this.peers.get(signal.fromPeerId) !== peerConn) return;
      await this.flushPendingIceCandidates(peerConn);
    } else if (signal.type === 'ice-candidate') {
      if (!isIceCandidateSignalData(signal.data)) return;
      const candidateInit: RTCIceCandidateInit = {
        candidate: signal.data.candidate,
        sdpMid: signal.data.sdpMid,
        sdpMLineIndex: signal.data.sdpMLineIndex,
        usernameFragment: signal.data.usernameFragment,
      };

      if (!peerConn) {
        const list = this.earlyIceCandidates.get(signal.fromPeerId) ?? [];
        if (list.length < MAX_BUFFERED_ICE_CANDIDATES) {
          list.push(candidateInit);
          this.earlyIceCandidates.set(signal.fromPeerId, list);
        }
        return;
      }

      if (peerConn.ignoreOffer) {
        return;
      }

      if (!peerConn.connection.remoteDescription) {
        const pending = peerConn.pendingIceCandidates ?? [];
        if (pending.length < MAX_BUFFERED_ICE_CANDIDATES) {
          pending.push(candidateInit);
          peerConn.pendingIceCandidates = pending;
        }
        return;
      }

      const candidate =
        typeof RTCIceCandidate !== 'undefined'
          ? new RTCIceCandidate(candidateInit)
          : candidateInit;
      await peerConn.connection.addIceCandidate(candidate);
    }
  }

  /**
   * Send a preview packet to all connected peers
   */
  sendPacket(packet: PreviewPacket): void {
    const data = encodePreviewPacket(packet);

    let sentCount = 0;
    for (const peer of this.peers.values()) {
      if (peer.isConnected && peer.dataChannel?.readyState === 'open') {
        try {
          peer.dataChannel.send(data);
          this.metrics.packetsSent++;
          this.metrics.bytesTransferred += data.byteLength;
          sentCount++;
        } catch (error) {
          console.error(`Failed to send packet to peer ${peer.peerId}:`, error);
        }
      }
    }

    if (sentCount > 0) {
      p2pLogger.logP2P('sendPacket', { strokeId: packet.id, peers: sentCount });
    }
  }

  /**
   * Send a cursor packet to all connected peers
   */
  sendCursorPacket(packet: CursorPacket): void {
    if (this.destroyed) return;
    const now = Date.now();
    const elapsed = now - this.lastCursorSentAt;
    if (elapsed >= this.cursorSendIntervalMs && !this.cursorFlushTimer) {
      this.lastCursorSentAt = now;
      this.writeCursorPacket(packet);
      return;
    }
    // Inside the throttle window: keep only the latest packet and send it on
    // the trailing edge so the final position (and drawing flag) always lands.
    this.pendingCursorPacket = packet;
    if (!this.cursorFlushTimer) {
      this.cursorFlushTimer = setTimeout(() => {
        this.cursorFlushTimer = null;
        const pending = this.pendingCursorPacket;
        this.pendingCursorPacket = null;
        if (!pending || this.destroyed) return;
        this.lastCursorSentAt = Date.now();
        this.writeCursorPacket(pending);
      }, Math.max(0, this.cursorSendIntervalMs - elapsed));
    }
  }

  private writeCursorPacket(packet: CursorPacket): void {
    const data = encodeCursorPacket(packet);

    for (const peer of this.peers.values()) {
      if (peer.isConnected && peer.dataChannel?.readyState === 'open') {
        try {
          peer.dataChannel.send(data);
          // Don't count cursor packets in metrics (too frequent)
        } catch {
          // Ignore cursor send errors
        }
      }
    }
  }

  /**
   * Get current metrics
   */
  getMetrics(): P2PMetrics {
    return { ...this.metrics };
  }

  /**
   * Clean up and disconnect
   */
  async destroy(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;

    // Drop any trailing cursor send
    if (this.cursorFlushTimer) {
      clearTimeout(this.cursorFlushTimer);
      this.cursorFlushTimer = null;
    }
    this.pendingCursorPacket = null;

    // Stop signal subscription or fallback polling
    if (this.signalUnsubscribe) {
      this.signalUnsubscribe();
      this.signalUnsubscribe = null;
    }
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
    }
    if (this.signalRetryTimer) {
      clearTimeout(this.signalRetryTimer);
      this.signalRetryTimer = null;
    }
    this.recheckSignals = null;
    this.processingSignalIds.clear();
    this.handledSignalIds.clear();
    this.signalFailureCounts.clear();
    this.earlyIceCandidates.clear();
    this.deleteFailureCount = 0;

    // Close all peer connections
    for (const peer of this.peers.values()) {
      peer.isConnected = false;
      if (peer.dataChannel) {
        peer.dataChannel.onopen = null;
        peer.dataChannel.onclose = null;
        peer.dataChannel.onmessage = null;
        peer.dataChannel.onerror = null;
        try {
          peer.dataChannel.close();
        } catch {
          // Ignore close errors during teardown
        }
      }
      peer.connection.onicecandidate = null;
      peer.connection.ondatachannel = null;
      peer.connection.onconnectionstatechange = null;
      peer.connection.oniceconnectionstatechange = null;
      try {
        peer.connection.close();
      } catch {
        // Ignore close errors during teardown
      }
    }
    this.peers.clear();
    this.metrics.connectedPeers = 0;

    // Leave P2P session
    try {
      await this.convexClient.mutation(api.webrtc.leaveP2PSession, {
        sessionId: this.sessionId,
        peerId: this.peerId,
        guestKey: this.guestKey,
        editKey: this.editKey,
      });
    } catch (error) {
      console.error('Error leaving P2P session:', error);
    }
  }
}
