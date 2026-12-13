import { apiFetch, subscribeTopic } from '../api';
import type { Id } from '../types';
import type { 
  P2PConfig, 
  PeerConnection, 
  ConnectionMode, 
  P2PMetrics,
  PreviewPacket,
  CursorPacket,
  P2PPacket 
} from './types';
import { loadConfig } from './config';
import { encodePreviewPacket, decodeP2PPacket, encodeCursorPacket } from './encoding';
import { p2pLogger } from '../p2p-logger';

export interface SignalRecord {
  id: Id<'webrtcSignals'>;
  fromPeerId: string;
  type: 'offer' | 'answer' | 'ice-candidate';
  data: any;
}

export interface SignalingClient {
  joinSession: (args: {
    sessionId: Id<'paintingSessions'>;
    peerId: string;
    guestKey?: string;
    editKey?: string;
  }) => Promise<{ peers: string[]; mode: ConnectionMode }>;
  sendSignal: (args: {
    sessionId: Id<'paintingSessions'>;
    fromPeerId: string;
    toPeerId: string;
    type: 'offer' | 'answer' | 'ice-candidate';
    data: any;
    guestKey?: string;
    editKey?: string;
  }) => Promise<void>;
  getSignals: (args: {
    sessionId: Id<'paintingSessions'>;
    peerId: string;
    guestKey?: string;
    editKey?: string;
  }) => Promise<SignalRecord[]>;
  deleteSignals: (args: {
    signalIds: Id<'webrtcSignals'>[];
    sessionId: Id<'paintingSessions'>;
    peerId: string;
    guestKey?: string;
    editKey?: string;
  }) => Promise<void>;
  leaveSession: (args: {
    sessionId: Id<'paintingSessions'>;
    peerId: string;
    guestKey?: string;
    editKey?: string;
  }) => Promise<void>;
  subscribeSignals?: (
    sessionId: Id<'paintingSessions'>,
    onUpdate: (payload?: { toPeerId?: string }) => void,
  ) => () => void;
}

export function createHttpSignalingClient(): SignalingClient {
  return {
    joinSession: async ({ sessionId, peerId, guestKey, editKey }) =>
      await apiFetch<{ peers: string[]; mode: ConnectionMode }>(
        `/app/sessions/${sessionId}/webrtc/join`,
        {
          method: 'POST',
          body: { peerId, guestKey, editKey },
          guestKey,
          editKey,
        },
      ),
    sendSignal: async ({ sessionId, fromPeerId, toPeerId, type, data, guestKey, editKey }) => {
      await apiFetch(`/app/sessions/${sessionId}/webrtc/signals`, {
        method: 'POST',
        body: { fromPeerId, toPeerId, type, data, guestKey, editKey },
        guestKey,
        editKey,
      });
    },
    getSignals: async ({ sessionId, peerId, guestKey, editKey }) =>
      await apiFetch<SignalRecord[]>(
        `/app/sessions/${sessionId}/webrtc/signals?peerId=${encodeURIComponent(peerId)}`,
        { guestKey, editKey },
      ),
    deleteSignals: async ({ signalIds, sessionId, peerId, guestKey, editKey }) => {
      await apiFetch(`/app/sessions/${sessionId}/webrtc/signals/delete`, {
        method: 'POST',
        body: { signalIds, peerId, guestKey, editKey },
        guestKey,
        editKey,
      });
    },
    leaveSession: async ({ sessionId, peerId, guestKey, editKey }) => {
      await apiFetch(`/app/sessions/${sessionId}/webrtc/leave`, {
        method: 'POST',
        body: { peerId, guestKey, editKey },
        guestKey,
        editKey,
      });
    },
    subscribeSignals: (sessionId, onUpdate) =>
      subscribeTopic(sessionId, 'webrtc', (payload) =>
        onUpdate(payload as { toPeerId?: string } | undefined),
      ),
  };
}

export interface P2PManagerOptions {
  sessionId: Id<"paintingSessions">;
  peerId: string;
  guestKey?: string;
  editKey?: string;
  signalingClient?: SignalingClient;
  onPacketReceived?: (peerId: string, packet: P2PPacket) => void;
  onPeerConnected?: (peerId: string) => void;
  onPeerDisconnected?: (peerId: string) => void;
  onModeChanged?: (mode: ConnectionMode) => void;
  cursorSendIntervalMs?: number;
}

export const DEFAULT_CURSOR_SEND_INTERVAL_MS = 33;
/** Delay before re-reading signals after a handling or delete failure. */
const SIGNAL_RETRY_MS = 1000;
/** Attempts before a signal that keeps failing to apply is dropped. */
const MAX_SIGNAL_ATTEMPTS = 5;

export class P2PManager {
  private config: P2PConfig;
  private peers: Map<string, PeerConnection> = new Map();
  private mode: ConnectionMode = 'mesh';
  private signalingClient: SignalingClient;
  private sessionId: Id<"paintingSessions">;
  private peerId: string;
  private guestKey?: string;
  private editKey?: string;
  private pollingInterval: ReturnType<typeof setInterval> | null = null;
  private signalUnsubscribe: (() => void) | null = null;
  private processingSignalIds = new Set<string>();
  private handledSignalIds = new Set<string>();
  private signalFailureCounts = new Map<string, number>();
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
    this.signalingClient = options.signalingClient ?? createHttpSignalingClient();
    this.sessionId = options.sessionId;
    this.peerId = options.peerId;
    this.guestKey = options.guestKey;
    this.editKey = options.editKey;
    this.onPacketReceived = options.onPacketReceived;
    this.onPeerConnected = options.onPeerConnected;
    this.onPeerDisconnected = options.onPeerDisconnected;
    this.onModeChanged = options.onModeChanged;
    this.cursorSendIntervalMs = options.cursorSendIntervalMs ?? DEFAULT_CURSOR_SEND_INTERVAL_MS;
    
    console.log('P2PManager created with peerId:', this.peerId);
  }

  /**
   * Initialize P2P connections
   */
  async init(): Promise<void> {
    try {
      console.log('🚀 P2P: Initializing...', { sessionId: this.sessionId, peerId: this.peerId });
      
      // Join P2P session and get list of peers
      const { peers, mode } = await this.signalingClient.joinSession({
        sessionId: this.sessionId,
        peerId: this.peerId,
        guestKey: this.guestKey,
        editKey: this.editKey,
      });

      console.log('🔍 P2P: Found peers:', peers.length, 'Mode:', mode);
      if (this.destroyed) {
        return;
      }
      this.mode = mode;
      this.onModeChanged?.(mode);

      // Connect to each peer
      for (const peerId of peers) {
        if (this.destroyed) {
          return;
        }
        console.log('🤝 P2P: Connecting to peer:', peerId);
        await this.connectToPeer(peerId);
      }

      if (this.destroyed) {
        return;
      }

      // Start polling for signaling messages
      this.startSignalPolling();
      console.log('✅ P2P: Initialization complete');
    } catch (error) {
      console.error('❌ P2P: Failed to initialize:', error);
      // No fallback - P2P is required
      throw error;
    }
  }

  /**
   * Connect to a specific peer
   */
  private async connectToPeer(targetPeerId: string): Promise<void> {
    if (this.peers.has(targetPeerId)) {
      return; // Already connected
    }

    const pc = new RTCPeerConnection({
      iceServers: this.config.iceServers,
    });

    const peerConn: PeerConnection = {
      peerId: targetPeerId,
      connection: pc,
      dataChannel: null,
      isConnected: false,
    };

    this.peers.set(targetPeerId, peerConn);

    // Set up ICE candidate handling
    pc.onicecandidate = async (event) => {
      if (event.candidate) {
        // Serialize ICE candidate to plain object for Convex
        await this.sendSignal(targetPeerId, 'ice-candidate', {
          candidate: event.candidate.candidate,
          sdpMid: event.candidate.sdpMid,
          sdpMLineIndex: event.candidate.sdpMLineIndex,
          usernameFragment: event.candidate.usernameFragment,
        });
      }
    };

    // Create data channel
    const dataChannel = pc.createDataChannel('paint-preview', this.config.dataChannelOptions);
    this.setupDataChannel(dataChannel, peerConn);

    // Create offer
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    // Serialize offer for Convex
    await this.sendSignal(targetPeerId, 'offer', {
      type: offer.type,
      sdp: offer.sdp,
    });
  }

  /**
   * Set up data channel event handlers
   */
  private setupDataChannel(channel: RTCDataChannel, peerConn: PeerConnection): void {
    peerConn.dataChannel = channel;

    // A destroyed manager must never report peers or packets: its channels
    // close asynchronously after destroy(), and a late onclose would otherwise
    // reach the owner's callbacks (and e.g. drop a peer a newer manager has).
    channel.onopen = () => {
      if (this.destroyed) return;
      console.log('✅ P2P: Data channel opened with peer:', peerConn.peerId);
      peerConn.isConnected = true;
      this.metrics.connectedPeers++;
      this.onPeerConnected?.(peerConn.peerId);
      p2pLogger.logP2P('peerConnected', { peerId: peerConn.peerId });
    };

    channel.onclose = () => {
      if (this.destroyed) return;
      const wasConnected = peerConn.isConnected;
      peerConn.isConnected = false;
      if (this.peers.get(peerConn.peerId) === peerConn) {
        this.peers.delete(peerConn.peerId);
      }
      if (wasConnected) {
        this.metrics.connectedPeers = Math.max(0, this.metrics.connectedPeers - 1);
      }
      this.onPeerDisconnected?.(peerConn.peerId);
    };

    channel.onmessage = (event) => {
      if (this.destroyed) return;
      this.handleDataChannelMessage(peerConn.peerId, event.data);
    };

    channel.onerror = (error) => {
      console.error(`Data channel error with peer ${peerConn.peerId}:`, error);
    };
  }

  /**
   * Handle incoming data channel messages
   */
  private handleDataChannelMessage(peerId: string, data: any): void {
    if (data instanceof ArrayBuffer) {
      const packet = decodeP2PPacket(data);
      if (packet) {
        this.metrics.packetsReceived++;
        this.metrics.bytesTransferred += data.byteLength;
        
        if (packet.t === 'pt') {
          p2pLogger.logP2P('receivePacket', { from: peerId, strokeId: packet.id });
        }
        
        this.onPacketReceived?.(peerId, packet);
      } else {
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
    data: any
  ): Promise<void> {
    await this.signalingClient.sendSignal({
      sessionId: this.sessionId,
      fromPeerId: this.peerId,
      toPeerId,
      type,
      data,
      guestKey: this.guestKey,
      editKey: this.editKey,
    });
  }

  /**
   * Process a batch of signaling messages and delete them once handled.
   * Deduplicates via processingSignalIds so overlapping reactive updates
   * never process the same signal twice. Signals that were handled but whose
   * delete failed are remembered in handledSignalIds so a retry only re-sends
   * the delete instead of re-applying them. Any failure schedules a re-check,
   * since the reactive query won't fire again unless its result changes.
   */
  private async processSignals(
    signals: Array<{
      id: Id<"webrtcSignals">;
      fromPeerId: string;
      type: 'offer' | 'answer' | 'ice-candidate';
      data: any;
    }>
  ): Promise<void> {
    if (this.destroyed || signals.length === 0) return;

    const freshSignals = signals.filter((s) => !this.processingSignalIds.has(s.id));
    if (freshSignals.length === 0) return;

    for (const s of freshSignals) {
      this.processingSignalIds.add(s.id);
    }

    let needsRetry = false;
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
          this.handledSignalIds.add(signal.id);
          this.signalFailureCounts.delete(signal.id);
          doneIds.push(signal.id);
        } catch (error) {
          const failures = (this.signalFailureCounts.get(signal.id) ?? 0) + 1;
          console.error(`Signal handling error (attempt ${failures}):`, error);
          if (failures >= MAX_SIGNAL_ATTEMPTS) {
            // Give up on a poisoned signal so it doesn't retry forever.
            this.signalFailureCounts.delete(signal.id);
            this.handledSignalIds.add(signal.id);
            doneIds.push(signal.id);
          } else {
            this.signalFailureCounts.set(signal.id, failures);
            needsRetry = true;
          }
        }
      }

      if (doneIds.length > 0 && !this.destroyed) {
        try {
          await this.signalingClient.deleteSignals({
            signalIds: doneIds,
            sessionId: this.sessionId,
            peerId: this.peerId,
            guestKey: this.guestKey,
            editKey: this.editKey,
          });
          for (const id of doneIds) {
            this.handledSignalIds.delete(id);
          }
        } catch (error) {
          console.error('Signal delete error:', error);
          needsRetry = true;
        }
      }
    } finally {
      for (const s of freshSignals) {
        this.processingSignalIds.delete(s.id);
      }
      if (needsRetry) {
        this.scheduleSignalRecheck();
      }
    }
  }

  /** Re-read the current signal set after a failure (watchQuery mode only). */
  private scheduleSignalRecheck(): void {
    if (this.destroyed || !this.recheckSignals || this.signalRetryTimer) return;
    this.signalRetryTimer = setTimeout(() => {
      this.signalRetryTimer = null;
      this.recheckSignals?.();
    }, SIGNAL_RETRY_MS);
  }

  /**
   * Subscribe to incoming signaling messages via Reverb topic invalidation,
   * with a periodic fallback poll to guarantee delivery if a push is missed.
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

    const fetchAndProcess = async () => {
      if (this.destroyed) return;
      try {
        const signals = await this.signalingClient.getSignals(signalArgs);
        if (this.destroyed) return;
        await this.processSignals(signals);
      } catch (error) {
        console.error('Signal polling error:', error);
      }
    };

    this.recheckSignals = () => {
      void fetchAndProcess();
    };

    if (this.signalingClient.subscribeSignals) {
      this.signalUnsubscribe = this.signalingClient.subscribeSignals(
        this.sessionId,
        (payload) => {
          if (payload?.toPeerId && payload.toPeerId !== this.peerId) {
            return;
          }
          void fetchAndProcess();
        },
      );
      void fetchAndProcess();
    }

    this.pollingInterval = setInterval(() => {
      void fetchAndProcess();
    }, 2000);
  }

  /**
   * Handle incoming signaling messages
   */
  private async handleSignal(signal: {
    id: any;
    fromPeerId: string;
    type: 'offer' | 'answer' | 'ice-candidate';
    data: any;
  }): Promise<void> {
    let peerConn = this.peers.get(signal.fromPeerId);

    if (signal.type === 'offer') {
      // Create new peer connection for incoming offer
      if (!peerConn) {
        const pc = new RTCPeerConnection({
          iceServers: this.config.iceServers,
        });

        peerConn = {
          peerId: signal.fromPeerId,
          connection: pc,
          dataChannel: null,
          isConnected: false,
        };

        this.peers.set(signal.fromPeerId, peerConn);

        // Set up ICE candidate handling
        pc.onicecandidate = async (event) => {
          if (event.candidate) {
            // Serialize ICE candidate to plain object for Convex
            await this.sendSignal(signal.fromPeerId, 'ice-candidate', {
              candidate: event.candidate.candidate,
              sdpMid: event.candidate.sdpMid,
              sdpMLineIndex: event.candidate.sdpMLineIndex,
              usernameFragment: event.candidate.usernameFragment,
            });
          }
        };

        // Set up data channel for incoming connection
        pc.ondatachannel = (event) => {
          this.setupDataChannel(event.channel, peerConn!);
        };
      }

      // Set remote description and create answer
      await peerConn.connection.setRemoteDescription(new RTCSessionDescription(signal.data));
      const answer = await peerConn.connection.createAnswer();
      await peerConn.connection.setLocalDescription(answer);
      // Serialize answer for Convex
      await this.sendSignal(signal.fromPeerId, 'answer', {
        type: answer.type,
        sdp: answer.sdp,
      });
    } else if (signal.type === 'answer' && peerConn) {
      await peerConn.connection.setRemoteDescription(new RTCSessionDescription(signal.data));
    } else if (signal.type === 'ice-candidate' && peerConn) {
      // Reconstruct RTCIceCandidate from plain object
      const candidate = new RTCIceCandidate(signal.data);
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
        } catch (error) {
          // Ignore cursor send errors
        }
      }
    }
  }

  /**
   * Disconnect and remove a specific peer (e.g. when evicted after edit-link rotation/revocation).
   */
  disconnectPeer(peerId: string): void {
    const peerConn = this.peers.get(peerId);
    if (!peerConn) return;
    const wasConnected = peerConn.isConnected;
    peerConn.isConnected = false;
    this.peers.delete(peerId);
    if (wasConnected) {
      this.metrics.connectedPeers = Math.max(0, this.metrics.connectedPeers - 1);
    }
    try {
      peerConn.dataChannel?.close();
    } catch {
      // ignore
    }
    try {
      peerConn.connection.close();
    } catch {
      // ignore
    }
    if (!this.destroyed) {
      this.onPeerDisconnected?.(peerId);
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

    // Close all peer connections
    for (const peer of this.peers.values()) {
      if (peer.dataChannel) {
        peer.dataChannel.close();
      }
      peer.connection.close();
    }
    this.peers.clear();

    // Leave P2P session
    try {
      await this.signalingClient.leaveSession({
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