import { mutation, query, internalMutation } from "./_generated/server";
import { v } from "convex/values";
import { assertCanModifySession, canReadSession, getSessionAccess } from "./sessionAuth";

export const MAX_VIEWER_STATES_PER_SESSION = 100;

function assertValidStrokeOrder(value: number): number {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new Error("lastAckedStrokeOrder must be a non-negative integer");
  }
  return value;
}

/**
 * Upsert (update or insert) the acknowledged stroke order for the authenticated
 * viewer in a session. Caller identity is strictly bound to ctx.auth (user._id).
 */
export const upsertViewerState = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    viewerId: v.optional(v.string()), // Optional; canonical identity comes from ctx.auth
    lastAckedStrokeOrder: v.number(),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new Error("Session not found");
    }
    const { user } = await assertCanModifySession(ctx, session, args.guestKey, {
      editKey: args.editKey,
    });
    if (!user) {
      throw new Error("Unauthorized");
    }
    const viewerId = String(user._id);
    if (args.viewerId !== undefined && args.viewerId !== viewerId) {
      throw new Error("Unauthorized");
    }

    const lastAckedStrokeOrder = assertValidStrokeOrder(args.lastAckedStrokeOrder);

    const existingState = await ctx.db
      .query("viewerStates")
      .withIndex("by_session_viewer", (q) =>
        q.eq("sessionId", args.sessionId).eq("viewerId", viewerId)
      )
      .first();

    if (existingState) {
      if (lastAckedStrokeOrder > existingState.lastAckedStrokeOrder) {
        await ctx.db.patch(existingState._id, {
          lastAckedStrokeOrder,
        });
      }
    } else {
      await ctx.db.insert("viewerStates", {
        sessionId: args.sessionId,
        viewerId,
        lastAckedStrokeOrder,
      });
    }
    return null;
  },
});

/**
 * Get the last acknowledged stroke order for the authenticated viewer in a session.
 */
export const getViewerState = query({
  args: {
    sessionId: v.id("paintingSessions"),
    viewerId: v.optional(v.string()),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.union(
    v.object({
      _id: v.id("viewerStates"),
      _creationTime: v.number(),
      sessionId: v.id("paintingSessions"),
      viewerId: v.string(),
      lastAckedStrokeOrder: v.number(),
    }),
    v.null()
  ),
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    const access = await getSessionAccess(ctx, session, args.guestKey, args.editKey);
    if (!access.canRead || !access.user) {
      return null;
    }
    const viewerId = String(access.user._id);
    if (args.viewerId !== undefined && args.viewerId !== viewerId) {
      return null;
    }
    return await ctx.db
      .query("viewerStates")
      .withIndex("by_session_viewer", (q) =>
        q.eq("sessionId", args.sessionId).eq("viewerId", viewerId)
      )
      .first();
  },
});

/**
 * Get viewer states for a session (bounded to 100 rows).
 */
export const getAllViewerStatesForSession = query({
  args: {
    sessionId: v.id("paintingSessions"),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.array(
    v.object({
      _id: v.id("viewerStates"),
      _creationTime: v.number(),
      sessionId: v.id("paintingSessions"),
      viewerId: v.string(),
      lastAckedStrokeOrder: v.number(),
    })
  ),
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (!(await canReadSession(ctx, session, args.guestKey, args.editKey))) {
      return [];
    }
    return await ctx.db
      .query("viewerStates")
      .withIndex("by_session_viewer", (q) => q.eq("sessionId", args.sessionId))
      .take(MAX_VIEWER_STATES_PER_SESSION);
  },
});

/**
 * Remove the authenticated viewer's own state, e.g., when they leave a session.
 */
export const removeViewerState = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    viewerId: v.optional(v.string()),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) {
      throw new Error("Session not found");
    }
    const { user } = await assertCanModifySession(ctx, session, args.guestKey, {
      editKey: args.editKey,
    });
    if (!user) {
      throw new Error("Unauthorized");
    }
    const viewerId = String(user._id);
    if (args.viewerId !== undefined && args.viewerId !== viewerId) {
      throw new Error("Unauthorized");
    }

    const existingState = await ctx.db
      .query("viewerStates")
      .withIndex("by_session_viewer", (q) =>
        q.eq("sessionId", args.sessionId).eq("viewerId", viewerId)
      )
      .first();

    if (existingState) {
      await ctx.db.delete(existingState._id);
    }
    return null;
  },
});

/**
 * Clear all viewer states for a session (useful when clearing the canvas).
 * Internal-only: no client callers, and it would otherwise let anyone wipe a
 * session's viewer sync state.
 */
export const clearSessionViewerStates = internalMutation({
  args: {
    sessionId: v.id("paintingSessions"),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const viewerStates = await ctx.db
      .query("viewerStates")
      .withIndex("by_session_viewer", (q) => q.eq("sessionId", args.sessionId))
      .collect();

    await Promise.all(
      viewerStates.map((viewerState) => ctx.db.delete(viewerState._id))
    );
    return null;
  },
});
