import { mutation, query, internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { assertCanModifySession, getSessionAccess } from "./sessionAuth";
import { webrtcSignalData } from "./schema";

/** Max rows a cleanup run deletes before rescheduling itself. */
const CLEANUP_BATCH_SIZE = 200;
const LEAVE_CLEANUP_BATCH_SIZE = 200;
const SIGNAL_TTL_MS = 60 * 1000;
const ACTIVE_PEER_WINDOW_MS = 60 * 1000;

export const MAX_SDP_LENGTH = 16_384;
export const MAX_ICE_CANDIDATE_LENGTH = 1_024;
const MAX_ICE_FIELD_LENGTH = 256;
export const MAX_PEER_ID_LENGTH = 128;
export const MAX_PENDING_SIGNALS_TO = 50;
export const MAX_PENDING_SIGNALS_FROM = 100;
export const MAX_GET_SIGNALS = 50;
export const MAX_DELETE_SIGNAL_IDS = 100;
const MAX_JOIN_PRESENCE_PEERS = 100;

type SdpSignalData = {
  type: "offer" | "answer";
  sdp: string;
};

type IceSignalData = {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
};

type WebRTCSignalData = SdpSignalData | IceSignalData;

function isValidSignalPayload(
  type: "offer" | "answer" | "ice-candidate",
  data: Doc<"webrtcSignals">["data"],
): data is WebRTCSignalData {
  if (type === "offer" || type === "answer") {
    return (
      "type" in data &&
      "sdp" in data &&
      data.type === type &&
      typeof data.sdp === "string"
    );
  }
  return "candidate" in data && typeof data.candidate === "string";
}

function assertValidSignalInput(
  type: "offer" | "answer" | "ice-candidate",
  data: WebRTCSignalData,
  toPeerId: string,
): void {
  if (toPeerId.length === 0 || toPeerId.length > MAX_PEER_ID_LENGTH) {
    throw new Error(`toPeerId must be between 1 and ${MAX_PEER_ID_LENGTH} characters`);
  }
  if (!isValidSignalPayload(type, data)) {
    throw new Error("Signal data does not match signal type");
  }
  if ("sdp" in data) {
    if (data.sdp.length === 0 || data.sdp.length > MAX_SDP_LENGTH) {
      throw new Error(`SDP payload must be between 1 and ${MAX_SDP_LENGTH} characters`);
    }
    return;
  }
  if (data.candidate.length > MAX_ICE_CANDIDATE_LENGTH) {
    throw new Error(`ICE candidate exceeds maximum length (${MAX_ICE_CANDIDATE_LENGTH})`);
  }
  if (typeof data.sdpMid === "string" && data.sdpMid.length > MAX_ICE_FIELD_LENGTH) {
    throw new Error("ICE candidate metadata exceeds maximum length");
  }
  if (
    typeof data.usernameFragment === "string" &&
    data.usernameFragment.length > MAX_ICE_FIELD_LENGTH
  ) {
    throw new Error("ICE candidate metadata exceeds maximum length");
  }
  if (
    typeof data.sdpMLineIndex === "number" &&
    (!Number.isInteger(data.sdpMLineIndex) || data.sdpMLineIndex < 0 || data.sdpMLineIndex > 65535)
  ) {
    throw new Error("Invalid ICE candidate sdpMLineIndex");
  }
}

/**
 * Authorization: require an authenticated user (`ctx.auth`) with edit access to
 * the live session, and bind caller peer identity strictly to `user._id`.
 * If a caller supplies `claimedPeerId`, it must match `user._id`.
 */
async function assertAuthenticatedPeerAccess(
  ctx: MutationCtx | QueryCtx,
  sessionId: Id<"paintingSessions">,
  guestKey: string | undefined,
  editKey: string | undefined,
  claimedPeerId: string | undefined,
): Promise<{ session: Doc<"paintingSessions">; peerId: string }> {
  const session = await ctx.db.get(sessionId);
  if (!session) {
    throw new Error("Session not found");
  }
  const { user } = await assertCanModifySession(ctx, session, guestKey, { editKey });
  if (!user) {
    throw new Error("Unauthorized");
  }
  const peerId = String(user._id);
  if (claimedPeerId !== undefined && claimedPeerId !== peerId) {
    throw new Error("Unauthorized");
  }
  return { session, peerId };
}

async function deletePeerSignalsBatch(
  ctx: MutationCtx,
  sessionId: Id<"paintingSessions">,
  peerId: string,
): Promise<void> {
  const [signalsTo, signalsFrom] = await Promise.all([
    ctx.db
      .query("webrtcSignals")
      .withIndex("by_session_to", (q) =>
        q.eq("sessionId", sessionId).eq("toPeerId", peerId)
      )
      .take(LEAVE_CLEANUP_BATCH_SIZE),
    ctx.db
      .query("webrtcSignals")
      .withIndex("by_session_from", (q) =>
        q.eq("sessionId", sessionId).eq("fromPeerId", peerId)
      )
      .take(LEAVE_CLEANUP_BATCH_SIZE),
  ]);

  const seenIds = new Set<string>();
  const idsToDelete: Id<"webrtcSignals">[] = [];
  for (const signal of [...signalsTo, ...signalsFrom]) {
    if (!seenIds.has(signal._id)) {
      seenIds.add(signal._id);
      idsToDelete.push(signal._id);
    }
  }
  await Promise.all(idsToDelete.map((id) => ctx.db.delete(id)));

  if (
    signalsTo.length === LEAVE_CLEANUP_BATCH_SIZE ||
    signalsFrom.length === LEAVE_CLEANUP_BATCH_SIZE
  ) {
    await ctx.scheduler.runAfter(0, internal.webrtc.cleanupPeerSignals, {
      sessionId,
      peerId,
    });
  }
}

/**
 * Join a P2P session and get list of current authenticated editor peers
 */
export const joinP2PSession = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    peerId: v.optional(v.string()), // Optional; canonical identity always comes from ctx.auth
    roomKey: v.optional(v.string()), // Deprecated: kept so older clients don't fail arg validation
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.object({
    peers: v.array(v.string()),
    mode: v.union(v.literal("mesh"), v.literal("sfu")),
  }),
  handler: async (ctx, args) => {
    const { peerId } = await assertAuthenticatedPeerAccess(
      ctx,
      args.sessionId,
      args.guestKey,
      args.editKey,
      args.peerId,
    );

    const cutoff = Date.now() - ACTIVE_PEER_WINDOW_MS;
    const activePeers = await ctx.db
      .query("userPresence")
      .withIndex("by_session_last_seen", (q) =>
        q.eq("sessionId", args.sessionId).gt("lastSeen", cutoff)
      )
      .order("desc")
      .take(MAX_JOIN_PRESENCE_PEERS);

    // Only return authenticated editor peers (p.userId), deduplicated, excluding self
    const peerSet = new Set<string>();
    for (const p of activePeers) {
      if (!p.userId) continue;
      const id = String(p.userId);
      if (id !== peerId) {
        peerSet.add(id);
      }
    }
    const peerIds = Array.from(peerSet);

    // Determine connection mode based on peer count
    const mode: "mesh" | "sfu" = peerIds.length >= 4 ? "sfu" : "mesh";

    return {
      peers: peerIds,
      mode,
    };
  },
});

/**
 * Send WebRTC signaling data (offer/answer/ICE)
 */
export const sendSignal = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    fromPeerId: v.optional(v.string()), // Optional; canonical sender always comes from ctx.auth
    toPeerId: v.string(),
    type: v.union(v.literal("offer"), v.literal("answer"), v.literal("ice-candidate")),
    data: webrtcSignalData,
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const { peerId: fromPeerId } = await assertAuthenticatedPeerAccess(
      ctx,
      args.sessionId,
      args.guestKey,
      args.editKey,
      args.fromPeerId,
    );

    assertValidSignalInput(args.type, args.data, args.toPeerId);

    // Enforce pending signal caps per recipient and per sender in parallel
    const [pendingTo, pendingFrom] = await Promise.all([
      ctx.db
        .query("webrtcSignals")
        .withIndex("by_session_to", (q) =>
          q.eq("sessionId", args.sessionId).eq("toPeerId", args.toPeerId)
        )
        .take(MAX_PENDING_SIGNALS_TO),
      ctx.db
        .query("webrtcSignals")
        .withIndex("by_session_from", (q) =>
          q.eq("sessionId", args.sessionId).eq("fromPeerId", fromPeerId)
        )
        .take(MAX_PENDING_SIGNALS_FROM),
    ]);

    if (pendingTo.length >= MAX_PENDING_SIGNALS_TO) {
      throw new Error("Too many pending signals for recipient");
    }
    if (pendingFrom.length >= MAX_PENDING_SIGNALS_FROM) {
      throw new Error("Too many pending signals from sender");
    }

    await ctx.db.insert("webrtcSignals", {
      sessionId: args.sessionId,
      fromPeerId,
      toPeerId: args.toPeerId,
      type: args.type,
      data: args.data,
      timestamp: Date.now(),
    });

    return null;
  },
});

/**
 * Retrieve pending signals for the authenticated peer.
 * Returns [] on missing/soft-deleted/unauthorized session or unauthenticated caller
 * so reactive subscriptions degrade cleanly without throwing.
 */
export const getSignals = query({
  args: {
    sessionId: v.id("paintingSessions"),
    peerId: v.optional(v.string()),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.array(v.object({
    id: v.id("webrtcSignals"),
    fromPeerId: v.string(),
    type: v.union(v.literal("offer"), v.literal("answer"), v.literal("ice-candidate")),
    data: webrtcSignalData,
  })),
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (!session || session.deletedAt !== undefined) {
      return [];
    }

    const access = await getSessionAccess(ctx, session, args.guestKey, args.editKey);
    if (!access.canEdit || !access.user) {
      return [];
    }

    const peerId = String(access.user._id);
    if (args.peerId !== undefined && args.peerId !== peerId) {
      return [];
    }

    const cutoff = Date.now() - SIGNAL_TTL_MS;
    const signals = await ctx.db
      .query("webrtcSignals")
      .withIndex("by_session_to_timestamp", (q) =>
        q.eq("sessionId", args.sessionId).eq("toPeerId", peerId).gt("timestamp", cutoff)
      )
      .take(MAX_GET_SIGNALS);

    const results: Array<{
      id: Id<"webrtcSignals">;
      fromPeerId: string;
      type: "offer" | "answer" | "ice-candidate";
      data: WebRTCSignalData;
    }> = [];
    for (const s of signals) {
      if (isValidSignalPayload(s.type, s.data)) {
        results.push({
          id: s._id,
          fromPeerId: s.fromPeerId,
          type: s.type,
          data: s.data,
        });
      }
    }
    return results;
  },
});

/**
 * Delete signals after reading (strictly scoped to caller's own toPeerId)
 */
export const deleteSignals = mutation({
  args: {
    signalIds: v.array(v.id("webrtcSignals")),
    sessionId: v.id("paintingSessions"),
    peerId: v.optional(v.string()),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const { peerId } = await assertAuthenticatedPeerAccess(
      ctx,
      args.sessionId,
      args.guestKey,
      args.editKey,
      args.peerId,
    );

    if (args.signalIds.length > MAX_DELETE_SIGNAL_IDS) {
      throw new Error(`At most ${MAX_DELETE_SIGNAL_IDS} signal IDs per call`);
    }

    const uniqueIds = Array.from(new Set(args.signalIds));
    const docs = await Promise.all(uniqueIds.map((id) => ctx.db.get(id)));
    await Promise.all(
      docs
        .filter(
          (doc): doc is NonNullable<typeof doc> =>
            doc !== null &&
            doc.sessionId === args.sessionId &&
            doc.toPeerId === peerId
        )
        .map((doc) => ctx.db.delete(doc._id))
    );
    return null;
  },
});

/**
 * Leave P2P session (bounded cleanup, reschedules if full)
 */
export const leaveP2PSession = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    peerId: v.optional(v.string()),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const { peerId } = await assertAuthenticatedPeerAccess(
      ctx,
      args.sessionId,
      args.guestKey,
      args.editKey,
      args.peerId,
    );

    await deletePeerSignalsBatch(ctx, args.sessionId, peerId);
    return null;
  },
});

/**
 * Internal continuation for bounded leaveP2PSession signal draining
 */
export const cleanupPeerSignals = internalMutation({
  args: {
    sessionId: v.id("paintingSessions"),
    peerId: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await deletePeerSignalsBatch(ctx, args.sessionId, args.peerId);
    return null;
  },
});

/**
 * Clean up old WebRTC signals (older than 1 minute)
 */
export const cleanupOldSignals = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    const oneMinuteAgo = Date.now() - SIGNAL_TTL_MS;

    const oldSignals = await ctx.db
      .query("webrtcSignals")
      .withIndex("by_timestamp", (q) => q.lt("timestamp", oneMinuteAgo))
      .take(CLEANUP_BATCH_SIZE);

    await Promise.all(oldSignals.map((signal) => ctx.db.delete(signal._id)));

    // Bounded batch: keep draining a backlog instead of waiting for the next cron tick.
    if (oldSignals.length === CLEANUP_BATCH_SIZE) {
      await ctx.scheduler.runAfter(0, internal.webrtc.cleanupOldSignals, {});
    }

    return null;
  },
});
