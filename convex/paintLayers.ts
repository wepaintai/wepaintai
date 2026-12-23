import { mutation, query } from "./_generated/server";
import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { assertCanModifySession, canReadSession } from "./sessionAuth";
import {
  normalizeUnifiedLayerOrders,
  reorderUnifiedLayer,
  validateLayerTransformFields,
} from "./layers";

export const MAX_PAINT_LAYERS_PER_SESSION = 50;
export const MAX_LAYER_NAME_LENGTH = 200;

function validateLayerName(name: string): string {
  if (name.trim().length === 0) {
    throw new Error("Layer name cannot be empty");
  }
  if (name.length > MAX_LAYER_NAME_LENGTH) {
    throw new Error(`Layer name is too long (max ${MAX_LAYER_NAME_LENGTH} characters)`);
  }
  return name;
}

function finiteOrderOrNegOne(order: number | undefined): number {
  return order !== undefined && Number.isFinite(order) ? order : -1;
}

// Query to get all paint layers for a session
export const getPaintLayers = query({
  args: {
    sessionId: v.id("paintingSessions"),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (!(await canReadSession(ctx, session, args.guestKey, args.editKey))) {
      return [];
    }
    const layers = await ctx.db
      .query("paintLayers")
      .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
      .collect();

    return layers.sort((a, b) => a.layerOrder - b.layerOrder);
  },
});

// Mutation to create a new paint layer
export const createPaintLayer = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    name: v.string(),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) throw new Error("Session not found");
    const { user } = await assertCanModifySession(ctx, session, args.guestKey, {
      editKey: args.editKey,
    });

    const name = validateLayerName(args.name);

    // Enforce per-session paint layer cap and peek top layer order across all tables
    const [existingPaintLayers, topPaint, topUploaded, topAI] = await Promise.all([
      ctx.db
        .query("paintLayers")
        .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
        .take(MAX_PAINT_LAYERS_PER_SESSION),
      ctx.db
        .query("paintLayers")
        .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
        .order("desc")
        .first(),
      ctx.db
        .query("uploadedImages")
        .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
        .order("desc")
        .first(),
      ctx.db
        .query("aiGeneratedImages")
        .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
        .order("desc")
        .first(),
    ]);

    if (existingPaintLayers.length >= MAX_PAINT_LAYERS_PER_SESSION) {
      throw new Error(
        `Maximum of ${MAX_PAINT_LAYERS_PER_SESSION} paint layers per session reached`
      );
    }

    const maxOrder = Math.max(
      -1,
      finiteOrderOrNegOne(topPaint?.layerOrder),
      finiteOrderOrNegOne(topUploaded?.layerOrder),
      finiteOrderOrNegOne(topAI?.layerOrder),
    );

    const layerId = await ctx.db.insert("paintLayers", {
      sessionId: args.sessionId,
      name,
      layerOrder: maxOrder + 1,
      visible: true,
      opacity: 1,
      createdBy: user?._id,
      createdAt: Date.now(),
    });

    return layerId;
  },
});

// Mutation to update paint layer properties
export const updatePaintLayer = mutation({
  args: {
    layerId: v.id("paintLayers"),
    name: v.optional(v.string()),
    visible: v.optional(v.boolean()),
    opacity: v.optional(v.number()),
    // Allow transforms here for convenience
    x: v.optional(v.number()),
    y: v.optional(v.number()),
    // Legacy uniform scale (will also set scaleX/scaleY if provided)
    scale: v.optional(v.number()),
    // New non-uniform scales
    scaleX: v.optional(v.number()),
    scaleY: v.optional(v.number()),
    rotation: v.optional(v.number()),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const layer = await ctx.db.get(args.layerId);
    if (!layer) throw new Error("Layer not found");
    const session = await ctx.db.get(layer.sessionId);
    if (!session) throw new Error("Session not found");
    await assertCanModifySession(ctx, session, args.guestKey, { editKey: args.editKey });

    const transformPatch = validateLayerTransformFields({
      x: args.x,
      y: args.y,
      scale: args.scale,
      scaleX: args.scaleX,
      scaleY: args.scaleY,
      rotation: args.rotation,
      opacity: args.opacity,
    });

    const cleanUpdates: Partial<Doc<"paintLayers">> = { ...transformPatch };
    if (args.name !== undefined) {
      cleanUpdates.name = validateLayerName(args.name);
    }
    if (args.visible !== undefined) {
      cleanUpdates.visible = args.visible;
    }

    if (Object.keys(cleanUpdates).length > 0) {
      await ctx.db.patch(args.layerId, cleanUpdates);
    }

    return args.layerId;
  },
});

// Dedicated transform updater (optional separate API)
export const updatePaintLayerTransform = mutation({
  args: {
    layerId: v.id("paintLayers"),
    x: v.optional(v.number()),
    y: v.optional(v.number()),
    // Legacy uniform scale (will also set scaleX/scaleY if provided)
    scale: v.optional(v.number()),
    // New non-uniform scales
    scaleX: v.optional(v.number()),
    scaleY: v.optional(v.number()),
    rotation: v.optional(v.number()),
    opacity: v.optional(v.number()),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const layer = await ctx.db.get(args.layerId);
    if (!layer) throw new Error("Layer not found");
    const session = await ctx.db.get(layer.sessionId);
    if (!session) throw new Error("Session not found");
    await assertCanModifySession(ctx, session, args.guestKey, { editKey: args.editKey });

    const updateFields = validateLayerTransformFields({
      x: args.x,
      y: args.y,
      scale: args.scale,
      scaleX: args.scaleX,
      scaleY: args.scaleY,
      rotation: args.rotation,
      opacity: args.opacity,
    });

    if (Object.keys(updateFields).length > 0) {
      await ctx.db.patch(args.layerId, updateFields);
    }
    return args.layerId;
  },
});

// Mutation to delete a paint layer and its strokes (including deletedStrokes)
export const deletePaintLayer = mutation({
  args: {
    layerId: v.id("paintLayers"),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const layer = await ctx.db.get(args.layerId);
    if (!layer) {
      throw new Error("Layer not found");
    }
    const session = await ctx.db.get(layer.sessionId);
    if (!session) throw new Error("Session not found");
    // Hard-destructive (strokes are deleted or re-parented with no backup):
    // owner only, even for edit-link collaborators.
    await assertCanModifySession(ctx, session, args.guestKey, { ownerOnly: true });

    // Check if this is the last paint layer
    const allPaintLayers = await ctx.db
      .query("paintLayers")
      .withIndex("by_session", (q) => q.eq("sessionId", layer.sessionId))
      .collect();

    if (allPaintLayers.length <= 1) {
      throw new Error("Cannot delete the last paint layer");
    }

    // Delete all live strokes AND soft-deleted strokes associated with this layer
    const [strokes, deletedStrokes] = await Promise.all([
      ctx.db
        .query("strokes")
        .withIndex("by_layer", (q) =>
          q.eq("sessionId", layer.sessionId).eq("layerId", args.layerId)
        )
        .collect(),
      ctx.db
        .query("deletedStrokes")
        .withIndex("by_session_layer_deleted", (q) =>
          q.eq("sessionId", layer.sessionId).eq("layerId", args.layerId)
        )
        .collect(),
    ]);

    await Promise.all([
      ...strokes.map((stroke) => ctx.db.delete(stroke._id)),
      ...deletedStrokes.map((ds) => ctx.db.delete(ds._id)),
      ctx.db.delete(args.layerId),
    ]);

    // Normalize layer order across ALL 3 tables so no cross-table collisions occur
    await normalizeUnifiedLayerOrders(ctx, layer.sessionId);
  },
});

// Mutation to reorder paint layers (delegates to unified layer reordering)
export const reorderPaintLayer = mutation({
  args: {
    layerId: v.id("paintLayers"),
    newOrder: v.number(),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const layer = await ctx.db.get(args.layerId);
    if (!layer) {
      throw new Error("Layer not found");
    }
    const session = await ctx.db.get(layer.sessionId);
    if (!session) throw new Error("Session not found");
    await assertCanModifySession(ctx, session, args.guestKey, { editKey: args.editKey });

    await reorderUnifiedLayer(ctx, layer.sessionId, args.layerId, args.newOrder, "newOrder");
  },
});

// Mutation to merge two paint layers
export const mergePaintLayers = mutation({
  args: {
    sourceLayerId: v.id("paintLayers"),
    targetLayerId: v.id("paintLayers"),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (args.sourceLayerId === args.targetLayerId) {
      throw new Error("Cannot merge a layer with itself");
    }

    const sourceLayer = await ctx.db.get(args.sourceLayerId);
    const targetLayer = await ctx.db.get(args.targetLayerId);

    if (!sourceLayer || !targetLayer) {
      throw new Error("One or both layers not found");
    }

    if (sourceLayer.sessionId !== targetLayer.sessionId) {
      throw new Error("Layers must belong to the same session");
    }
    const session = await ctx.db.get(sourceLayer.sessionId);
    if (!session) throw new Error("Session not found");
    // Hard-destructive (strokes are deleted or re-parented with no backup):
    // owner only, even for edit-link collaborators.
    await assertCanModifySession(ctx, session, args.guestKey, { ownerOnly: true });

    // Get all live strokes AND deletedStrokes from source layer
    const [sourceStrokes, sourceDeletedStrokes] = await Promise.all([
      ctx.db
        .query("strokes")
        .withIndex("by_layer", (q) =>
          q.eq("sessionId", sourceLayer.sessionId).eq("layerId", args.sourceLayerId)
        )
        .collect(),
      ctx.db
        .query("deletedStrokes")
        .withIndex("by_session_layer_deleted", (q) =>
          q.eq("sessionId", sourceLayer.sessionId).eq("layerId", args.sourceLayerId)
        )
        .collect(),
    ]);

    // Re-parent live strokes & deletedStrokes to target layer and delete source layer
    await Promise.all([
      ...sourceStrokes.map((stroke) =>
        ctx.db.patch(stroke._id, { layerId: args.targetLayerId })
      ),
      ...sourceDeletedStrokes.map((ds) =>
        ctx.db.patch(ds._id, { layerId: args.targetLayerId })
      ),
      ctx.db.delete(args.sourceLayerId),
    ]);

    // Normalize layer order across ALL 3 tables so no cross-table collisions occur
    await normalizeUnifiedLayerOrders(ctx, sourceLayer.sessionId);
  },
});

// Mutation to ensure a default paint layer exists for a session
export const ensureDefaultPaintLayer = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) throw new Error("Session not found");
    const { user } = await assertCanModifySession(ctx, session, args.guestKey, {
      editKey: args.editKey,
    });

    const existingLayers = await ctx.db
      .query("paintLayers")
      .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
      .first();

    if (!existingLayers) {
      const layerId = await ctx.db.insert("paintLayers", {
        sessionId: args.sessionId,
        name: "Layer 1",
        layerOrder: session.paintLayerOrder ?? 0,
        visible: true,
        opacity: 1,
        createdBy: user?._id,
        createdAt: Date.now(),
      });

      return layerId;
    }

    return existingLayers._id;
  },
});
