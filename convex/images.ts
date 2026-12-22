import { ConvexError, v } from "convex/values";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type QueryCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { assertCanModifySession, canReadSession, keysMatch } from "./sessionAuth";
import {
  assertFiniteNumber,
  assertValidImageDimensions,
  MAX_AI_IMAGE_DIMENSION,
  MAX_IMAGE_DIMENSION,
  MAX_OPEN_UPLOAD_INTENTS,
  MAX_UPLOAD_BYTES,
  MAX_UPLOAD_INTENTS_PER_WINDOW,
  sanitizeCanvasDimension,
  sanitizeFilename,
  UPLOAD_INTENT_TTL_MS,
  UPLOAD_RATE_WINDOW_MS,
} from "./imageValidation";
import { generateUploadToken, sha256Hex } from "./uploadToken";
import {
  deleteStorageIfUnreferenced,
  resolveAIOutputOwner,
  transferAIOutputToLayer,
} from "./storageLifecycle";
import {
  normalizeUnifiedLayerOrders,
  reorderUnifiedLayer,
  validateLayerTransformFields,
} from "./layers";

// ---------------------------------------------------------------------------
// Image upload flow (AUD-009)
//
// 1. createUploadIntent (mutation): session edit access + rate limit; returns
//    {intentId, uploadToken}. Only the token's SHA-256 is stored.
// 2. POST /uploads/image (HTTP action, convex/imageUploadHttp.ts): checks the
//    intent + token, reads the body under a hard byte cap, validates the image
//    bytes, stores the blob and calls attachUploadToIntent, which records the
//    storageId and decoded metadata on the intent in one mutation.
// 3. commitImageUpload (mutation): re-checks session access and the token and
//    creates the uploadedImages row from the intent's recorded storageId. No
//    client-supplied storageId is accepted anywhere in this flow.
// Expired, uncommitted intents have their blob deleted by
// cleanupExpiredUploadIntents.
// ---------------------------------------------------------------------------

/** Message for clients still running the pre-intent upload code. */
export const RELOAD_TO_UPLOAD_MESSAGE = "Please reload the page to upload images";

type UploadCheckFailure = { ok: false; status: number; error: string };

/**
 * Rate-limit bucket for upload intents. Signed-in users are limited across all
 * sessions; a guest owner is identified by the session's owner key; anonymous
 * edit-link holders share one bucket per session (a random, non-matching
 * guestKey grants nothing, so it can't be rotated to evade).
 */
function uploadRateKey(
  session: Doc<"paintingSessions">,
  user: Doc<"users"> | null,
  guestKey: string | undefined,
): string {
  if (user) return `user:${user._id}`;
  if (session.guestOwnerKey && guestKey && keysMatch(session.guestOwnerKey, guestKey)) {
    return `guest:${session._id}`;
  }
  return `anon:${session._id}`;
}

/**
 * Shared upload-time checks for an intent (used before reading the request
 * body and again, transactionally, when recording the stored blob).
 */
async function checkIntentForUpload(
  ctx: QueryCtx,
  intent: Doc<"imageUploadIntents"> | null,
  uploadTokenHash: string,
  now: number,
): Promise<UploadCheckFailure | null> {
  if (
    !intent ||
    !intent.uploadTokenHash ||
    !keysMatch(intent.uploadTokenHash, uploadTokenHash)
  ) {
    return { ok: false, status: 403, error: "Invalid upload token" };
  }
  if (intent.consumedAt !== undefined) {
    return { ok: false, status: 409, error: "Upload intent already used" };
  }
  if (intent.storageId !== undefined) {
    return { ok: false, status: 409, error: "An image was already uploaded for this intent" };
  }
  if (now > intent.expiresAt) {
    return { ok: false, status: 410, error: "Upload intent expired" };
  }
  const session = await ctx.db.get(intent.sessionId);
  if (!session || session.deletedAt !== undefined) {
    return { ok: false, status: 404, error: "Session not found" };
  }
  if (intent.editKeyHash !== undefined) {
    if (!session.editKey || !keysMatch(intent.editKeyHash, sha256Hex(session.editKey))) {
      return { ok: false, status: 403, error: "Edit link is no longer valid" };
    }
  }
  return null;
}

// Create a single-use upload intent for the caller. The returned uploadToken
// is the only credential for POST /uploads/image and commitImageUpload.
export const createUploadIntent = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.object({
    intentId: v.id("imageUploadIntents"),
    uploadToken: v.string(),
    expiresAt: v.number(),
    maxBytes: v.number(),
  }),
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) throw new ConvexError("Session not found");
    const { user } = await assertCanModifySession(ctx, session, args.guestKey, {
      editKey: args.editKey,
    });

    const now = Date.now();
    const rateKey = uploadRateKey(session, user, args.guestKey);
    const recent = await ctx.db
      .query("imageUploadIntents")
      .withIndex("by_rate_key", (q) =>
        q.eq("rateKey", rateKey).gt("createdAt", now - UPLOAD_RATE_WINDOW_MS),
      )
      .take(MAX_UPLOAD_INTENTS_PER_WINDOW);
    if (recent.length >= MAX_UPLOAD_INTENTS_PER_WINDOW) {
      throw new ConvexError("Too many image uploads. Please try again later.");
    }
    const open = recent.filter(
      (intent) => intent.consumedAt === undefined && intent.expiresAt >= now,
    ).length;
    if (open >= MAX_OPEN_UPLOAD_INTENTS) {
      throw new ConvexError(
        "Too many uploads in progress. Please wait for them to finish and try again.",
      );
    }

    const isOwner =
      (!!user && session.createdBy === user._id) ||
      (!!session.guestOwnerKey && !!args.guestKey && keysMatch(session.guestOwnerKey, args.guestKey));
    const editKeyHash = !isOwner && session.editKey ? sha256Hex(session.editKey) : undefined;

    const uploadToken = generateUploadToken();
    const expiresAt = now + UPLOAD_INTENT_TTL_MS;
    const intentId = await ctx.db.insert("imageUploadIntents", {
      sessionId: args.sessionId,
      userId: user?._id,
      createdAt: now,
      expiresAt,
      uploadTokenHash: sha256Hex(uploadToken),
      editKeyHash,
      rateKey,
    });
    return { intentId, uploadToken, expiresAt, maxBytes: MAX_UPLOAD_BYTES };
  },
});

// Pre-body check for the upload HTTP action, so unauthenticated bodies are
// never read or stored.
export const checkUploadIntent = internalQuery({
  args: {
    intentId: v.string(),
    uploadTokenHash: v.string(),
  },
  handler: async (ctx, args): Promise<{ ok: true } | UploadCheckFailure> => {
    const intentId = ctx.db.normalizeId("imageUploadIntents", args.intentId);
    const intent = intentId ? await ctx.db.get(intentId) : null;
    const failure = await checkIntentForUpload(ctx, intent, args.uploadTokenHash, Date.now());
    return failure ?? { ok: true };
  },
});

// Record a validated, freshly stored blob on its intent. Exactly one blob can
// ever be attached to an intent: if the intent is no longer uploadable (token
// mismatch, already uploaded by a concurrent request, consumed or expired),
// the just-stored blob is deleted in this same transaction.
export const attachUploadToIntent = internalMutation({
  args: {
    intentId: v.string(),
    uploadTokenHash: v.string(),
    storageId: v.id("_storage"),
    mimeType: v.string(),
    width: v.number(),
    height: v.number(),
  },
  handler: async (ctx, args): Promise<{ ok: true } | UploadCheckFailure> => {
    const intentId = ctx.db.normalizeId("imageUploadIntents", args.intentId);
    const intent = intentId ? await ctx.db.get(intentId) : null;
    const now = Date.now();
    const failure = await checkIntentForUpload(ctx, intent, args.uploadTokenHash, now);
    if (failure || !intent) {
      await deleteStorageIfUnreferenced(ctx, args.storageId);
      return failure ?? { ok: false, status: 403, error: "Invalid upload token" };
    }
    await ctx.db.patch(intent._id, {
      storageId: args.storageId,
      uploadedAt: now,
      mimeType: args.mimeType,
      width: args.width,
      height: args.height,
    });
    return { ok: true };
  },
});

// Create the image layer from an intent whose bytes were uploaded and
// validated by POST /uploads/image. The blob, MIME type and dimensions come
// only from the intent. If this throws, the blob stays attached to the
// unconsumed intent and is deleted by the cleanup cron once it expires.
export const commitImageUpload = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    intentId: v.id("imageUploadIntents"),
    uploadToken: v.string(),
    filename: v.string(),
    x: v.number(),
    y: v.number(),
    canvasWidth: v.optional(v.number()),
    canvasHeight: v.optional(v.number()),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  returns: v.id("uploadedImages"),
  handler: async (ctx, args): Promise<Id<"uploadedImages">> => {
    const uploadSession = await ctx.db.get(args.sessionId);
    if (!uploadSession) throw new ConvexError("Session not found");
    const { user } = await assertCanModifySession(ctx, uploadSession, args.guestKey, {
      editKey: args.editKey,
    });

    const intent = await ctx.db.get(args.intentId);
    if (
      !intent ||
      intent.sessionId !== args.sessionId ||
      !intent.uploadTokenHash ||
      !keysMatch(intent.uploadTokenHash, sha256Hex(args.uploadToken))
    ) {
      throw new ConvexError("Invalid upload intent");
    }
    if (intent.userId !== user?._id) {
      throw new Error("Unauthorized");
    }
    if (intent.consumedAt !== undefined) {
      throw new ConvexError("Upload intent already used");
    }
    if (Date.now() > intent.expiresAt) {
      throw new ConvexError("Upload intent expired");
    }
    if (
      intent.storageId === undefined ||
      intent.mimeType === undefined ||
      intent.width === undefined ||
      intent.height === undefined
    ) {
      throw new ConvexError("The image upload has not finished");
    }

    const { width, height } = assertValidImageDimensions(
      intent.width,
      intent.height,
      MAX_IMAGE_DIMENSION
    );
    const x = assertFiniteNumber(args.x, "x");
    const y = assertFiniteNumber(args.y, "y");
    const filename = sanitizeFilename(args.filename);

    // Get the current max layer order from ALL layers (uploaded, AI, paint) using O(1) index peeks
    const [topUploaded, topAI, topPaint] = await Promise.all([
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
      ctx.db
        .query("paintLayers")
        .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
        .order("desc")
        .first(),
    ]);

    const paintLayerOrder = uploadSession.paintLayerOrder ?? 0;
    const canvasWidth = sanitizeCanvasDimension(
      args.canvasWidth ?? uploadSession.canvasWidth,
      width
    );
    const canvasHeight = sanitizeCanvasDimension(
      args.canvasHeight ?? uploadSession.canvasHeight,
      height
    );

    const scaleX = canvasWidth / width;
    const scaleY = canvasHeight / height;
    // Use "cover" fit (fill canvas; may crop) but never upscale above 1
    const computedScale = Math.min(Math.max(scaleX, scaleY), 1);

    const maxLayerOrder = Math.max(
      paintLayerOrder,
      topUploaded?.layerOrder ?? -1,
      topAI?.layerOrder ?? -1,
      topPaint?.layerOrder ?? -1,
    );

    const newLayerOrder = maxLayerOrder + 1;

    await ctx.db.patch(args.intentId, { consumedAt: Date.now() });

    const imageId = await ctx.db.insert("uploadedImages", {
      sessionId: args.sessionId,
      userId: user?._id,
      storageId: intent.storageId,
      filename,
      mimeType: intent.mimeType,
      width,
      height,
      x,
      y,
      scale: computedScale,
      scaleX: computedScale,
      scaleY: computedScale,
      rotation: 0,
      opacity: 1,
      layerOrder: newLayerOrder,
    });

    return imageId;
  },
});

// Retired upload API. Clients loaded before the intent-based flow call these;
// they fail loudly with a reload prompt instead of misbehaving. The argument
// validators match the old signatures so the message is what callers see.
export const generateUploadUrl = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    guestKey: v.optional(v.string()),
  },
  handler: async () => {
    throw new ConvexError(RELOAD_TO_UPLOAD_MESSAGE);
  },
});

export const uploadImage = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    storageId: v.id("_storage"),
    filename: v.string(),
    mimeType: v.string(),
    width: v.number(),
    height: v.number(),
    x: v.number(),
    y: v.number(),
    canvasWidth: v.optional(v.number()),
    canvasHeight: v.optional(v.number()),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async () => {
    throw new ConvexError(RELOAD_TO_UPLOAD_MESSAGE);
  },
});

// Add an AI-generated image layer from an AI output blob. The blob must be an
// unplaced output of a completed AI operation of this session (ownership moves
// to the new layer) or a blob already placed in this session; the URL is
// derived from the blob server-side, never taken from the client. Client
// dimensions are bounded.
export const addAIGeneratedImage = mutation({
  args: {
    sessionId: v.id("paintingSessions"),
    storageId: v.id("_storage"),
    // Ignored; accepted only so clients that still send it keep validating.
    imageUrl: v.optional(v.string()),
    width: v.number(),
    height: v.number(),
    canvasWidth: v.optional(v.number()),
    canvasHeight: v.optional(v.number()),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (!session) throw new Error("Session not found");
    await assertCanModifySession(ctx, session, args.guestKey, { editKey: args.editKey });

    const { width, height } = assertValidImageDimensions(
      args.width,
      args.height,
      MAX_AI_IMAGE_DIMENSION
    );

    const outputOwner = await resolveAIOutputOwner(ctx, args.sessionId, args.storageId);
    const persistedImageUrl = await ctx.storage.getUrl(args.storageId);
    if (!persistedImageUrl) throw new Error("Storage object not found");

    // Get the current max layer order from ALL layers using O(1) index peeks
    const [topUploaded, topAI, topPaint] = await Promise.all([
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
      ctx.db
        .query("paintLayers")
        .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
        .order("desc")
        .first(),
    ]);

    // Canvas size: client hint (bounded), else the session's, else a default
    const canvasWidth = sanitizeCanvasDimension(
      args.canvasWidth || session.canvasWidth,
      800
    );
    const canvasHeight = sanitizeCanvasDimension(
      args.canvasHeight || session.canvasHeight,
      600
    );

    // Find max layer order across all layers, starting with the paint layer
    const maxLayerOrder = Math.max(
      session.paintLayerOrder ?? 0,
      topUploaded?.layerOrder ?? -1,
      topAI?.layerOrder ?? -1,
      topPaint?.layerOrder ?? -1,
    );

    // Set new image to top layer
    const newLayerOrder = maxLayerOrder + 1;

    // Calculate scale to fit the AI image within canvas while maintaining aspect ratio
    const scaleX = canvasWidth / width;
    const scaleY = canvasHeight / height;
    const scale = Math.min(scaleX, scaleY); // Use min to fit within canvas

    // Center the image on the canvas
    const x = canvasWidth / 2;
    const y = canvasHeight / 2;

    // Store the original AI image dimensions and calculate scale/position
    const imageId = await ctx.db.insert("aiGeneratedImages", {
      sessionId: args.sessionId,
      imageUrl: persistedImageUrl,
      storageId: args.storageId,
      width,
      height,
      x: x,
      y: y,
      scale: scale,
      scaleX: scale,
      scaleY: scale,
      rotation: 0,
      opacity: 1,
      layerOrder: newLayerOrder,
      createdAt: Date.now(),
    });
    // The layer now owns the blob; the operation row keeps only a marker
    await transferAIOutputToLayer(ctx, outputOwner, imageId);

    return imageId;
  },
});

// Get all images for a session (both uploaded and AI-generated)
export const getSessionImages = query({
  args: {
    sessionId: v.id("paintingSessions"),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    // Authorization: allow if public, owner, guest owner, or valid editKey
    const session = await ctx.db.get(args.sessionId);
    if (!(await canReadSession(ctx, session, args.guestKey, args.editKey))) {
      return [];
    }
    // Fetch uploaded and AI-generated images in parallel
    const [uploadedImages, aiImages] = await Promise.all([
      ctx.db
        .query("uploadedImages")
        .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
        .collect(),
      ctx.db
        .query("aiGeneratedImages")
        .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
        .collect(),
    ]);

    const [uploadedWithUrls, aiWithType] = await Promise.all([
      Promise.all(
        uploadedImages.map(async (image) => {
          const url = await ctx.storage.getUrl(image.storageId);
          return {
            ...image,
            url,
            type: "uploaded" as const,
          };
        })
      ),
      Promise.all(
        aiImages.map(async (image) => {
          const resolvedUrl = image.storageId
            ? (await ctx.storage.getUrl(image.storageId)) ?? image.imageUrl
            : image.imageUrl;
          return {
            ...image,
            imageUrl: resolvedUrl,
            url: resolvedUrl,
            type: "ai-generated" as const,
            // Map to match uploaded image structure
            storageId: image.storageId ?? null,
            filename: "ai-generated.png",
            mimeType: "image/png",
            userId: undefined,
          };
        })
      ),
    ]);

    // Combine and sort by layer order
    const allImages = [...uploadedWithUrls, ...aiWithType];
    return allImages.sort((a, b) => a.layerOrder - b.layerOrder);
  },
});

// Update image transform (position, scale, rotation)
export const updateImageTransform = mutation({
  args: {
    imageId: v.union(v.id("uploadedImages"), v.id("aiGeneratedImages")),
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
    const { imageId, guestKey, editKey, ...updates } = args;
    const image = await ctx.db.get(imageId);
    if (!image) throw new Error("Image not found");
    const session = await ctx.db.get(image.sessionId);
    if (!session) throw new Error("Session not found");
    await assertCanModifySession(ctx, session, guestKey, { editKey });

    const updateFields = validateLayerTransformFields(updates);
    if (Object.keys(updateFields).length > 0) {
      await ctx.db.patch(imageId, updateFields);
    }
  },
});

// Update AI-generated image transform (position, scale, rotation, opacity)
export const updateAIImageTransform = mutation({
  args: {
    imageId: v.id("aiGeneratedImages"),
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
    const { imageId, guestKey, editKey, ...updates } = args;
    const image = await ctx.db.get(imageId);
    if (!image) throw new Error("AI image not found");
    const session = await ctx.db.get(image.sessionId);
    if (!session) throw new Error("Session not found");
    await assertCanModifySession(ctx, session, guestKey, { editKey });

    const updateFields = validateLayerTransformFields(updates);
    if (Object.keys(updateFields).length > 0) {
      await ctx.db.patch(imageId, updateFields);
    }
  },
});

// Update image layer order (delegates to unified layer reordering)
export const updateImageLayerOrder = mutation({
  args: {
    imageId: v.id("uploadedImages"),
    newLayerOrder: v.number(),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const image = await ctx.db.get(args.imageId);
    if (!image) throw new Error("Image not found");
    const session = await ctx.db.get(image.sessionId);
    if (!session) throw new Error("Session not found");
    await assertCanModifySession(ctx, session, args.guestKey, { editKey: args.editKey });

    await reorderUnifiedLayer(
      ctx,
      image.sessionId,
      args.imageId,
      args.newLayerOrder,
      "newLayerOrder",
    );
  },
});

// Delete an image
export const deleteImage = mutation({
  args: {
    imageId: v.id("uploadedImages"),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const image = await ctx.db.get(args.imageId);
    if (!image) throw new Error("Image not found");
    const session = await ctx.db.get(image.sessionId);
    if (!session) throw new Error("Session not found");
    // Hard delete (layer, attached strokes and the stored file): owner only,
    // even for edit-link collaborators.
    await assertCanModifySession(ctx, session, args.guestKey, { ownerOnly: true });

    // Delete any strokes & deletedStrokes attached to this image layer in parallel
    const [attachedStrokes, attachedDeleted] = await Promise.all([
      ctx.db
        .query("strokes")
        .withIndex("by_layer", (q) =>
          q.eq("sessionId", image.sessionId).eq("layerId", args.imageId)
        )
        .collect(),
      ctx.db
        .query("deletedStrokes")
        .withIndex("by_session_layer_deleted", (q) =>
          q.eq("sessionId", image.sessionId).eq("layerId", args.imageId)
        )
        .collect(),
    ]);
    await Promise.all([
      ...attachedStrokes.map((s) => ctx.db.delete(s._id)),
      ...attachedDeleted.map((ds) => ctx.db.delete(ds._id)),
    ]);

    // Delete the record first so reference counting excludes this row, then
    // the blob unless another live record still references it
    await ctx.db.delete(args.imageId);
    await deleteStorageIfUnreferenced(ctx, image.storageId);

    // Normalize layer order across ALL 3 tables so no cross-table collisions occur
    await normalizeUnifiedLayerOrders(ctx, image.sessionId);
  },
});

export const UPLOAD_INTENT_CLEANUP_BUDGET = 50;

// Cron cleanup for upload intents, bounded to a shared total budget of 50
// intents per run (reschedules itself while work remains):
// 1. Expired, unconsumed intents: delete the uploaded blob (if any) and mark
//    the intent abandoned, in one transaction. The row itself is kept until
//    the rate-limit window has passed so it still counts toward the limit.
// 2. Intents older than the rate-limit window: delete the row (and, as a
//    fallback, any blob a still-unconsumed intent holds).
// Committed intents' blobs belong to their uploadedImages row and are never
// touched here.
export const cleanupExpiredUploadIntents = internalMutation({
  args: {},
  returns: v.object({ abandoned: v.number(), purged: v.number() }),
  handler: async (ctx): Promise<{ abandoned: number; purged: number }> => {
    const now = Date.now();
    let remaining = UPLOAD_INTENT_CLEANUP_BUDGET;

    const expiredOpen = await ctx.db
      .query("imageUploadIntents")
      .withIndex("by_open_expires", (q) =>
        q.eq("consumedAt", undefined).lt("expiresAt", now),
      )
      .take(remaining);
    for (const intent of expiredOpen) {
      // Clear the intent's reference first so reference counting excludes it
      await ctx.db.patch(intent._id, {
        consumedAt: now,
        abandonedAt: now,
        storageId: undefined,
      });
      await deleteStorageIfUnreferenced(ctx, intent.storageId);
    }
    remaining -= expiredOpen.length;

    let purged = 0;
    let staleHitLimit = false;
    if (remaining > 0) {
      const stale = await ctx.db
        .query("imageUploadIntents")
        .withIndex("by_expires", (q) =>
          q.lt("expiresAt", now - UPLOAD_RATE_WINDOW_MS),
        )
        .take(remaining);
      for (const intent of stale) {
        await ctx.db.delete(intent._id);
        if (intent.consumedAt === undefined) {
          await deleteStorageIfUnreferenced(ctx, intent.storageId);
        }
      }
      purged = stale.length;
      staleHitLimit = stale.length === remaining;
    }

    if (expiredOpen.length === UPLOAD_INTENT_CLEANUP_BUDGET || staleHitLimit) {
      await ctx.scheduler.runAfter(0, internal.images.cleanupExpiredUploadIntents, {});
    }

    return { abandoned: expiredOpen.length, purged };
  },
});

// Get AI-generated images for a session
export const getAIGeneratedImages = query({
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
    const aiImages = await ctx.db
      .query("aiGeneratedImages")
      .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
      .collect();

    const resolved = await Promise.all(
      aiImages.map(async (image) => ({
        ...image,
        imageUrl: image.storageId
          ? (await ctx.storage.getUrl(image.storageId)) ?? image.imageUrl
          : image.imageUrl,
      }))
    );
    return resolved.sort((a, b) => a.layerOrder - b.layerOrder);
  },
});

// Update AI image layer order (delegates to unified layer reordering)
export const updateAIImageLayerOrder = mutation({
  args: {
    imageId: v.id("aiGeneratedImages"),
    newLayerOrder: v.number(),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const image = await ctx.db.get(args.imageId);
    if (!image) throw new Error("AI image not found");
    const session = await ctx.db.get(image.sessionId);
    if (!session) throw new Error("Session not found");
    await assertCanModifySession(ctx, session, args.guestKey, { editKey: args.editKey });

    await reorderUnifiedLayer(
      ctx,
      image.sessionId,
      args.imageId,
      args.newLayerOrder,
      "newLayerOrder",
    );
  },
});

// Delete an AI-generated image
export const deleteAIImage = mutation({
  args: {
    imageId: v.id("aiGeneratedImages"),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const image = await ctx.db.get(args.imageId);
    if (!image) {
      throw new Error("AI image not found");
    }

    const session = await ctx.db.get(image.sessionId);
    if (!session) throw new Error("Session not found");
    // Hard delete (layer, attached strokes and the stored file): owner only,
    // even for edit-link collaborators.
    await assertCanModifySession(ctx, session, args.guestKey, { ownerOnly: true });

    // Delete any strokes & deletedStrokes attached to this AI image layer in parallel
    const [attachedStrokes, attachedDeleted] = await Promise.all([
      ctx.db
        .query("strokes")
        .withIndex("by_layer", (q) =>
          q.eq("sessionId", image.sessionId).eq("layerId", args.imageId)
        )
        .collect(),
      ctx.db
        .query("deletedStrokes")
        .withIndex("by_session_layer_deleted", (q) =>
          q.eq("sessionId", image.sessionId).eq("layerId", args.imageId)
        )
        .collect(),
    ]);
    await Promise.all([
      ...attachedStrokes.map((s) => ctx.db.delete(s._id)),
      ...attachedDeleted.map((ds) => ctx.db.delete(ds._id)),
    ]);

    // Delete the record first so reference counting excludes this row, then
    // the backing blob unless another live record still references it
    await ctx.db.delete(args.imageId);
    await deleteStorageIfUnreferenced(ctx, image.storageId);

    // Normalize layer order across ALL 3 tables so no cross-table collisions occur
    await normalizeUnifiedLayerOrders(ctx, image.sessionId);
  },
});
