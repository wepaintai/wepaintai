import { v } from "convex/values";
import { mutation, type MutationCtx } from "./_generated/server";
import type { Doc, Id } from "./_generated/dataModel";
import { assertCanModifySession } from "./sessionAuth";
import { assertFiniteNumber } from "./imageValidation";

export interface LayerTransformInput {
  x?: number;
  y?: number;
  scale?: number;
  scaleX?: number;
  scaleY?: number;
  rotation?: number;
  opacity?: number;
}

export interface LayerTransformPatch {
  x?: number;
  y?: number;
  scale?: number;
  scaleX?: number;
  scaleY?: number;
  rotation?: number;
  opacity?: number;
}

export function assertValidLayerOrder(value: number, label = "newOrder"): number {
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`${label} must be a finite integer`);
  }
  return value;
}

export function validateLayerTransformFields(updates: LayerTransformInput): LayerTransformPatch {
  const patch: LayerTransformPatch = {};
  if (updates.x !== undefined) {
    patch.x = assertFiniteNumber(updates.x, "x");
  }
  if (updates.y !== undefined) {
    patch.y = assertFiniteNumber(updates.y, "y");
  }
  if (updates.scale !== undefined) {
    const scale = assertFiniteNumber(updates.scale, "scale");
    patch.scale = scale;
    patch.scaleX = scale;
    patch.scaleY = scale;
  }
  if (updates.scaleX !== undefined) {
    patch.scaleX = assertFiniteNumber(updates.scaleX, "scaleX");
  }
  if (updates.scaleY !== undefined) {
    patch.scaleY = assertFiniteNumber(updates.scaleY, "scaleY");
  }
  if (updates.rotation !== undefined) {
    patch.rotation = assertFiniteNumber(updates.rotation, "rotation");
  }
  if (updates.opacity !== undefined) {
    if (!Number.isFinite(updates.opacity) || updates.opacity < 0 || updates.opacity > 1) {
      throw new Error("opacity must be a finite number between 0 and 1");
    }
    patch.opacity = updates.opacity;
  }
  return patch;
}

type UnifiedLayerEntry =
  | { id: string; type: "paint"; order: number; createdAt: number; dbId: Id<"paintLayers"> }
  | { id: "painting-layer"; type: "legacy-paint"; order: number; createdAt: number }
  | { id: string; type: "uploaded"; order: number; createdAt: number; dbId: Id<"uploadedImages"> }
  | { id: string; type: "ai"; order: number; createdAt: number; dbId: Id<"aiGeneratedImages"> };

function sortUnifiedLayers(layers: UnifiedLayerEntry[]): UnifiedLayerEntry[] {
  return [...layers].sort((a, b) => {
    const aFinite = Number.isFinite(a.order);
    const bFinite = Number.isFinite(b.order);
    if (aFinite !== bFinite) return aFinite ? -1 : 1;
    if (aFinite && bFinite && a.order !== b.order) return a.order - b.order;
    if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
    return a.id.localeCompare(b.id);
  });
}

async function loadUnifiedLayers(
  ctx: MutationCtx,
  sessionId: Id<"paintingSessions">,
  session: Doc<"paintingSessions"> | null,
): Promise<UnifiedLayerEntry[]> {
  const [uploadedImages, aiImages, paintLayers] = await Promise.all([
    ctx.db
      .query("uploadedImages")
      .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
      .collect(),
    ctx.db
      .query("aiGeneratedImages")
      .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
      .collect(),
    ctx.db
      .query("paintLayers")
      .withIndex("by_session", (q) => q.eq("sessionId", sessionId))
      .collect(),
  ]);

  const allLayers: UnifiedLayerEntry[] = [];

  if (paintLayers.length > 0) {
    for (const layer of paintLayers) {
      allLayers.push({
        id: layer._id,
        type: "paint",
        order: layer.layerOrder,
        createdAt: layer.createdAt ?? layer._creationTime,
        dbId: layer._id,
      });
    }
  } else if (session) {
    // Legacy single-paint-layer fallback when a session has no paintLayers rows
    allLayers.push({
      id: "painting-layer",
      type: "legacy-paint",
      order: session.paintLayerOrder ?? 0,
      createdAt: session._creationTime,
    });
  }

  for (const img of uploadedImages) {
    allLayers.push({
      id: img._id,
      type: "uploaded",
      order: img.layerOrder,
      createdAt: img._creationTime,
      dbId: img._id,
    });
  }

  for (const img of aiImages) {
    allLayers.push({
      id: img._id,
      type: "ai",
      order: img.layerOrder,
      createdAt: img.createdAt ?? img._creationTime,
      dbId: img._id,
    });
  }

  return sortUnifiedLayers(allLayers);
}

async function applyUnifiedLayerOrders(
  ctx: MutationCtx,
  sessionId: Id<"paintingSessions">,
  orderedLayers: UnifiedLayerEntry[],
): Promise<void> {
  await Promise.all(
    orderedLayers.map(async (layer, index) => {
      if (layer.order === index) return;
      if (layer.type === "paint") {
        await ctx.db.patch(layer.dbId, { layerOrder: index });
      } else if (layer.type === "legacy-paint") {
        await ctx.db.patch(sessionId, { paintLayerOrder: index });
      } else if (layer.type === "uploaded") {
        await ctx.db.patch(layer.dbId, { layerOrder: index });
      } else {
        await ctx.db.patch(layer.dbId, { layerOrder: index });
      }
    }),
  );
}

/**
 * Normalize layerOrder across ALL 3 layer tables (paintLayers, uploadedImages,
 * aiGeneratedImages) into sequential integer orders 0..n-1 so deleting or
 * merging layers never leaves cross-table layerOrder collisions.
 */
export async function normalizeUnifiedLayerOrders(
  ctx: MutationCtx,
  sessionId: Id<"paintingSessions">,
): Promise<void> {
  const session = await ctx.db.get(sessionId);
  const ordered = await loadUnifiedLayers(ctx, sessionId, session);
  await applyUnifiedLayerOrders(ctx, sessionId, ordered);
}

/**
 * Reorder a single layer within the session's unified layer stack by array
 * index and assign clean sequential integer orders 0..n-1 across all 3 tables.
 */
export async function reorderUnifiedLayer(
  ctx: MutationCtx,
  sessionId: Id<"paintingSessions">,
  layerId: string,
  newOrder: number,
  label = "newOrder",
): Promise<void> {
  const validatedOrder = assertValidLayerOrder(newOrder, label);
  const session = await ctx.db.get(sessionId);
  const allLayers = await loadUnifiedLayers(ctx, sessionId, session);

  const currentIndex = allLayers.findIndex((l) => l.id === layerId);
  if (currentIndex === -1) {
    throw new Error("Layer not found");
  }

  const maxIndex = allLayers.length - 1;
  const targetIndex = Math.max(0, Math.min(validatedOrder, maxIndex));

  const [moved] = allLayers.splice(currentIndex, 1);
  allLayers.splice(targetIndex, 0, moved);

  await applyUnifiedLayerOrders(ctx, sessionId, allLayers);
}

// Unified layer reordering that handles paint, uploaded images, and AI images
export const reorderLayer = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    layerId: v.string(), // Paint layer ID, image ID, or legacy 'painting-layer'
    newOrder: v.number(),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) throw new Error("Session not found");
    await assertCanModifySession(ctx, session, args.guestKey, { editKey: args.editKey });

    await reorderUnifiedLayer(ctx, args.sessionId, args.layerId, args.newOrder, "newOrder");
  },
});
