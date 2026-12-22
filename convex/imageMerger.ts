import { v } from "convex/values";
import { action, query, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { canReadSession } from "./sessionAuth";
import { beginErrorMessage } from "./aiOperations";
import {
  BILLED_FAILURE_NOTE,
  REFUNDED_FAILURE_NOTE,
  cancelPrediction,
  createPrediction,
  extractOutputUrl,
  fetchAndValidateReplicateImage,
  isModerationError,
  pollPrediction,
  sanitizeErrorMessage,
  sanitizeProviderError,
} from "./replicate";

const AI_GEN_DEBUG = process.env.AI_GEN_DEBUG === "true";
function debugLog(...args: unknown[]) {
  if (AI_GEN_DEBUG) console.log(...args);
}

// Internal-only query to resolve layer storage URLs for the mergeImages action.
// Never exposed publicly because it returns signed Convex _storage URLs.
export const getLayerImageUrl = internalQuery({
  args: {
    sessionId: v.id("paintingSessions"),
    layerId: v.string(),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (!(await canReadSession(ctx, session, args.guestKey, args.editKey))) {
      return null;
    }
    // Direct O(1) lookup by normalized ID instead of scanning session images
    const aiImageId = ctx.db.normalizeId("aiGeneratedImages", args.layerId);
    if (aiImageId) {
      const aiImage = await ctx.db.get(aiImageId);
      if (aiImage && aiImage.sessionId === args.sessionId) {
        // Prefer a fresh URL from the backing blob; legacy layers only have a URL
        const url = aiImage.storageId
          ? (await ctx.storage.getUrl(aiImage.storageId)) ?? aiImage.imageUrl
          : aiImage.imageUrl;
        return { url, type: "ai-generated" };
      }
    }

    const uploadedImageId = ctx.db.normalizeId("uploadedImages", args.layerId);
    if (uploadedImageId) {
      const uploadedImage = await ctx.db.get(uploadedImageId);
      if (uploadedImage && uploadedImage.sessionId === args.sessionId) {
        // Get the storage URL for uploaded images
        const url = await ctx.storage.getUrl(uploadedImage.storageId);
        return { url, type: "uploaded" };
      }
    }

    // Layer not found
    return null;
  },
});

// Main action to merge images using Replicate
export const mergeImages = action({
  args: {
    sessionId: v.id("paintingSessions"),
    firstLayerId: v.string(),
    secondLayerId: v.string(),
    controlLayerId: v.optional(v.string()),
    mergeMode: v.union(v.literal("full"), v.literal("left_right"), v.literal("top_bottom")),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ success: boolean; imageUrl?: string; storageId?: Id<"_storage">; error?: string }> => {
    debugLog("[IMAGE-MERGE] mergeImages action called with:", {
      firstLayerId: args.firstLayerId,
      secondLayerId: args.secondLayerId,
      mergeMode: args.mergeMode,
    });

    const access = await ctx.runQuery(internal.sessionAuth.verifySessionAccess, {
      sessionId: args.sessionId,
      guestKey: args.guestKey,
      editKey: args.editKey,
      requireAuth: true,
    });
    if (access.status === "not_found") {
      return { success: false, error: "Session not found" };
    }
    if (access.status === "unauthenticated") {
      return { success: false, error: "Please sign in to use image merging." };
    }
    if (access.status !== "ok") {
      return { success: false, error: "Unauthorized" };
    }

    // Get Replicate API token from environment before reserving tokens
    const replicateToken = process.env.REPLICATE_API_TOKEN;
    if (!replicateToken) {
      console.error("[IMAGE-MERGE] REPLICATE_API_TOKEN not configured");
      return { success: false, error: "Image merging not configured" };
    }

    // Validate layers exist and resolve their URLs BEFORE reserving tokens or
    // creating an operation row (prevents free refund-loop DB spam).
    const [firstLayerResult, secondLayerResult, controlLayerResult] = await Promise.all([
      ctx.runQuery(internal.imageMerger.getLayerImageUrl, {
        sessionId: args.sessionId,
        layerId: args.firstLayerId,
        guestKey: args.guestKey,
        editKey: args.editKey,
      }),
      ctx.runQuery(internal.imageMerger.getLayerImageUrl, {
        sessionId: args.sessionId,
        layerId: args.secondLayerId,
        guestKey: args.guestKey,
        editKey: args.editKey,
      }),
      args.controlLayerId
        ? ctx.runQuery(internal.imageMerger.getLayerImageUrl, {
            sessionId: args.sessionId,
            layerId: args.controlLayerId,
            guestKey: args.guestKey,
            editKey: args.editKey,
          })
        : Promise.resolve(null),
    ]);

    if (!firstLayerResult?.url) {
      return { success: false, error: "First layer not found or has no image." };
    }
    if (!secondLayerResult?.url) {
      return { success: false, error: "Second layer not found or has no image." };
    }
    if (args.controlLayerId && !controlLayerResult?.url) {
      return { success: false, error: "Control layer not found or has no image." };
    }

    const firstImageUrl = firstLayerResult.url;
    const secondImageUrl = secondLayerResult.url;
    const controlImageUrl = controlLayerResult?.url ?? undefined;

    // Insert the operation row and reserve 1 token atomically BEFORE any
    // provider spending. Users without tokens never get a row.
    const begin = await ctx.runMutation(internal.aiOperations.beginOperation, {
      sessionId: args.sessionId,
      guestKey: args.guestKey,
      editKey: args.editKey,
      operation: {
        type: "image-merge",
        firstLayerId: args.firstLayerId,
        secondLayerId: args.secondLayerId,
        controlLayerId: args.controlLayerId,
        mergeMode: args.mergeMode,
      },
    });
    if (begin.status !== "ok") {
      return { success: false, error: beginErrorMessage(begin.status) };
    }
    const mergeId = begin.operationId;

    const fail = async (error: string, outcome: "refund" | "billed") => {
      await ctx.runMutation(internal.aiOperations.failOperation, {
        operationType: "image-merge",
        operationId: mergeId,
        outcome,
        error,
      });
      const note = outcome === "billed" ? BILLED_FAILURE_NOTE : REFUNDED_FAILURE_NOTE;
      return { success: false as const, error: `${error} ${note}` };
    };

    let predictionId: string | null = null;
    try {
      const input: Record<string, unknown> = {
        image_1: firstImageUrl,
        image_2: secondImageUrl,
        merge_option: args.mergeMode,
        output_format: "png",
      };
      if (controlImageUrl) {
        input.control_image = controlImageUrl;
      }

      const modelVersion =
        process.env.REPLICATE_IMAGE_MERGER_VERSION ||
        "db2c826b6a7215fd31695acb73b5b2c91a077f88a2a264c003745e62901e2867";

      const created = await createPrediction(replicateToken, {
        version: modelVersion, // fofr/image-merger version
        input,
      });
      if (created.kind === "rejected") {
        console.error("[IMAGE-MERGE] Replicate rejected the request:", {
          httpStatus: created.httpStatus,
          message: created.message,
        });
        return await fail("Failed to start image merge.", "refund");
      }
      predictionId = created.id;

      // From here on the provider has accepted (and bills) the request.
      await ctx.runMutation(internal.aiOperations.markOperationProcessing, {
        operationType: "image-merge",
        operationId: mergeId,
        replicateId: predictionId,
      });

      const result = await pollPrediction(replicateToken, predictionId);
      if (result.kind === "timeout" || result.kind === "poll_error") {
        if (result.kind === "poll_error") {
          console.error("[IMAGE-MERGE] Status polling failed:", result.message);
        }
        await cancelPrediction(replicateToken, predictionId);
        return await fail("Merge timed out and was canceled.", "billed");
      }
      if (result.kind === "failed") {
        const message = isModerationError(result.error)
          ? "Content moderation flagged these images. Please try different images."
          : `Merge failed: ${sanitizeProviderError(result.error)}.`;
        return await fail(message, "billed");
      }

      const imageUrl = extractOutputUrl(result.output);
      if (!imageUrl) {
        return await fail("Replicate returned an invalid result.", "billed");
      }

      // Download & validate into Convex storage so the result URL doesn't
      // expire and non-image payloads cannot be stored.
      let finalUrl: string | null = null;
      let storedId: Id<"_storage"> | null = null;
      try {
        const downloaded = await fetchAndValidateReplicateImage(imageUrl);
        storedId = await ctx.storage.store(
          new Blob([downloaded.bytes], { type: downloaded.mimeType }),
        );
        finalUrl = await ctx.storage.getUrl(storedId);
      } catch (error) {
        console.error("[IMAGE-MERGE] Error storing image:", sanitizeErrorMessage(error));
      }
      if (!storedId || !finalUrl) {
        if (storedId) await ctx.storage.delete(storedId).catch(() => {});
        return await fail("Failed to save the merged image.", "billed");
      }

      // Records the output blob with the status, or deletes it if the result
      // can't be written.
      let completion: "completed" | "access_lost" | "already_terminal" | "not_found";
      try {
        completion = await ctx.runMutation(internal.aiOperations.completeOperation, {
          operationType: "image-merge",
          operationId: mergeId,
          resultImageUrl: finalUrl,
          resultStorageId: storedId,
          guestKey: args.guestKey,
          editKey: args.editKey,
        });
      } catch (error) {
        await ctx.storage.delete(storedId).catch(() => {});
        throw error;
      }
      if (completion !== "completed") {
        return {
          success: false,
          error:
            completion === "access_lost"
              ? `You no longer have access to this painting, so the result was discarded. ${BILLED_FAILURE_NOTE}`
              : `This merge was already finalized. ${BILLED_FAILURE_NOTE}`,
        };
      }

      return { success: true, imageUrl: finalUrl, storageId: storedId };
    } catch (error) {
      console.error("[IMAGE-MERGE] Image merge error:", sanitizeErrorMessage(error));
      if (predictionId) await cancelPrediction(replicateToken, predictionId);
      return await fail("An error occurred during merge.", predictionId ? "billed" : "refund");
    }
  },
});

// Query to get recent image merges for a session with safe public projection
// (never exposing raw userId, replicateId, or internal error strings).
export const getSessionMerges = query({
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
    const merges = await ctx.db
      .query("imageMerges")
      .withIndex("by_session", (q) => q.eq("sessionId", args.sessionId))
      .order("desc")
      .take(10);

    return await Promise.all(
      merges.map(async (m) => {
        let storageId = m.mergedImageStorageId;
        if (!storageId && m.placedImageId) {
          const layer = await ctx.db.get(m.placedImageId);
          if (layer && layer.sessionId === args.sessionId) {
            storageId = layer.storageId;
          }
        }
        const isManagedStorage =
          m.mergedImageStorageId !== undefined ||
          m.placedImageId !== undefined ||
          m.placedAt !== undefined ||
          m.outputExpiresAt !== undefined;
        const resolvedUrl = storageId
          ? ((await ctx.storage.getUrl(storageId)) ?? undefined)
          : isManagedStorage
            ? undefined
            : m.resultImageUrl;

        return {
          _id: m._id,
          sessionId: m.sessionId,
          firstLayerId: m.firstLayerId,
          secondLayerId: m.secondLayerId,
          controlLayerId: m.controlLayerId,
          mergeMode: m.mergeMode,
          status: m.status,
          resultImageUrl: m.status === "completed" ? resolvedUrl : undefined,
          mergedImageStorageId: storageId,
          createdAt: m.createdAt,
          completedAt: m.completedAt,
        };
      }),
    );
  },
});
