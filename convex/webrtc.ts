import { mutation, query, internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import { Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { assertCanModifySession } from "./sessionAuth";

/** Max rows a cleanup run deletes before rescheduling itself. */
const CLEANUP_BATCH_SIZE = 200;

/**
 * Authorization: allow owner, guest owner, or valid editKey collaborator,
 * rejecting soft-deleted sessions and read-only public viewers.
 */
async function assertSessionAccess(
  ctx: MutationCtx | QueryCtx,
  sessionId: Id<"paintingSessions">,
  guestKey: string | undefined,
  editKey?: string
) {
  const session = await ctx.db.get(sessionId);
  if (!session) {
    throw new Error("Session not found");
  }
  await assertCanModifySession(ctx, session, guestKey, { editKey });
  return session;
}

/**
 * Join a P2P session and get list of current peers
 */
export const joinP2PSession = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    peerId: v.string(), // Client-generated peer ID
    roomKey: v.optional(v.string()), // Deprecated: kept so older clients don't fail arg validation
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.object({
    peers: v.array(v.string()),
    mode: v.union(v.literal("mesh"), v.literal("sfu")),
  }),
  handler: async (ctx, args) => {
    await assertSessionAccess(ctx, args.sessionId, args.guestKey, args.editKey);

    // Get active peers from presence data using composite index
    const thirtySecondsAgo = Date.now() - 30 * 1000;
    const activePeers = await ctx.db
      .query("userPresence")
      .withIndex("by_session_last_seen", (q) =>
        q.eq("sessionId", args.sessionId).gt("lastSeen", thirtySecondsAgo)
      )
      .collect();
    
    // Extract peer IDs - use userId if it matches a user ID pattern, otherwise use userName
    const peerIds = activePeers
      .map(p => (p.userId ? p.userId.toString() : p.userName))
      .filter(id => id !== args.peerId);
    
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
    fromPeerId: v.string(),
    toPeerId: v.string(),
    type: v.union(v.literal("offer"), v.literal("answer"), v.literal("ice-candidate")),
    data: v.any(), // SDP or ICE candidate data
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await assertSessionAccess(ctx, args.sessionId, args.guestKey, args.editKey);

    // Store signal in database
    await ctx.db.insert("webrtcSignals", {
      sessionId: args.sessionId,
      fromPeerId: args.fromPeerId,
      toPeerId: args.toPeerId,
      type: args.type,
      data: args.data,
      timestamp: Date.now(),
    });
    
    return null;
  },
});

/**
 * Retrieve pending signals for a peer
 */
export const getSignals = query({
  args: {
    sessionId: v.id("paintingSessions"),
    peerId: v.string(),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.array(v.object({
    id: v.id("webrtcSignals"),
    fromPeerId: v.string(),
    type: v.union(v.literal("offer"), v.literal("answer"), v.literal("ice-candidate")),
    data: v.any(),
  })),
  handler: async (ctx, args) => {
    await assertSessionAccess(ctx, args.sessionId, args.guestKey, args.editKey);

    // Get signals for this peer
    const signals = await ctx.db
      .query("webrtcSignals")
      .withIndex("by_session_to", (q) => 
        q.eq("sessionId", args.sessionId).eq("toPeerId", args.peerId)
      )
      .collect();
    
    // Note: In a query handler, we cannot delete. Signals will be cleaned up by the cron job
    // or we could create a separate mutation to delete them after reading
    
    // Return the necessary fields including ID for deletion
    return signals.map(s => ({
      id: s._id,
      fromPeerId: s.fromPeerId,
      type: s.type,
      data: s.data,
    }));
  },
});

/**
 * Delete signals after reading
 */
export const deleteSignals = mutation({
  args: {
    signalIds: v.array(v.id("webrtcSignals")),
    sessionId: v.id("paintingSessions"),
    peerId: v.string(),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await assertSessionAccess(ctx, args.sessionId, args.guestKey, args.editKey);

    const docs = await Promise.all(args.signalIds.map((id) => ctx.db.get(id)));
    await Promise.all(
      docs
        .filter(
          (doc): doc is NonNullable<typeof doc> =>
            doc !== null &&
            doc.sessionId === args.sessionId &&
            doc.toPeerId === args.peerId
        )
        .map((doc) => ctx.db.delete(doc._id))
    );
    return null;
  },
});

/**
 * Leave P2P session (cleanup)
 */
export const leaveP2PSession = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    peerId: v.string(),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await assertSessionAccess(ctx, args.sessionId, args.guestKey, args.editKey);

    // Clean up pending signals addressed to or sent from this peer in parallel
    const [signalsTo, signalsFrom] = await Promise.all([
      ctx.db
        .query("webrtcSignals")
        .withIndex("by_session_to", (q) =>
          q.eq("sessionId", args.sessionId).eq("toPeerId", args.peerId)
        )
        .collect(),
      ctx.db
        .query("webrtcSignals")
        .withIndex("by_session_from", (q) =>
          q.eq("sessionId", args.sessionId).eq("fromPeerId", args.peerId)
        )
        .collect(),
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
    const oneMinuteAgo = Date.now() - 60 * 1000;
    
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