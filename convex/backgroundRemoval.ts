import { ConvexError, v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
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
  validateImageDataUrl,
} from "./replicate";

const AI_GEN_DEBUG = process.env.AI_GEN_DEBUG === "true";
function debugLog(...args: unknown[]) {
  if (AI_GEN_DEBUG) console.log(...args);
}

// User-facing failures are thrown as ConvexError so their message reaches the
// client even where plain server errors are redacted to "Server Error".
export const removeBackground = action({
  args: {
    sessionId: v.id("paintingSessions"),
    imageData: v.string(),
    targetLayerId: v.optional(v.string()),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ success: true; imageUrl: string; storageId: Id<"_storage"> }> => {
    debugLog("[BG-REMOVAL] Starting background removal process");

    const access = await ctx.runQuery(internal.sessionAuth.verifySessionAccess, {
      sessionId: args.sessionId,
      guestKey: args.guestKey,
      editKey: args.editKey,
      requireAuth: true,
    });

    if (access.status === "not_found") {
      throw new ConvexError("Session not found");
    }
    if (access.status === "unauthenticated") {
      throw new ConvexError("Please sign in to remove backgrounds.");
    }
    if (access.status !== "ok") {
      throw new ConvexError("You don't have permission to edit this painting");
    }

    // Enforce validated base64 image data URLs before reserving tokens or
    // contacting Replicate (blocks arbitrary URL pass-through / SSRF).
    const validatedImage = validateImageDataUrl(args.imageData, undefined, { allowGif: true });
    if (!validatedImage.ok) {
      throw new ConvexError(validatedImage.error);
    }

    // Get Replicate API token from environment before reserving tokens
    const replicateToken = process.env.REPLICATE_API_TOKEN;
    if (!replicateToken) {
      throw new ConvexError("Replicate API token not configured");
    }

    // Insert the operation row and reserve 1 token atomically BEFORE any
    // provider spending. Users without tokens never get a row.
    const begin = await ctx.runMutation(internal.aiOperations.beginOperation, {
      sessionId: args.sessionId,
      guestKey: args.guestKey,
      editKey: args.editKey,
      operation: { type: "background-removal", targetLayerId: args.targetLayerId },
    });
    if (begin.status === "not_found") {
      throw new ConvexError("Session not found");
    }
    if (begin.status === "insufficient_tokens") {
      throw new ConvexError("Insufficient tokens. Background removal costs 1 token.");
    }
    if (begin.status === "unauthenticated") {
      throw new ConvexError("Please sign in to remove backgrounds.");
    }
    if (begin.status === "too_many_active") {
      throw new ConvexError(beginErrorMessage("too_many_active"));
    }
    if (begin.status !== "ok") {
      throw new ConvexError("You don't have permission to edit this painting");
    }
    const operationId = begin.operationId;

    let predictionId: string | null = null;
    let alreadySettled = false;

    const fail = async (error: string, outcome: "refund" | "billed"): Promise<never> => {
      await ctx.runMutation(internal.aiOperations.failOperation, {
        operationType: "background-removal",
        operationId,
        outcome,
        error,
      });
      alreadySettled = true;
      const note = outcome === "billed" ? BILLED_FAILURE_NOTE : REFUNDED_FAILURE_NOTE;
      throw new ConvexError(`${error} ${note}`);
    };

    try {
      debugLog("[BG-REMOVAL] Running Replicate model...");
      const modelVersion =
        process.env.REPLICATE_BG_REMOVAL_VERSION ||
        "a029dff38972b5fda4ec5d75d7d1cd25aeff621d2cf4946a41055d7db66b80bc";

      const created = await createPrediction(replicateToken, {
        version: modelVersion,
        input: {
          image: validatedImage.value.dataUrl,
        },
      });
      if (created.kind === "rejected") {
        console.error("[BG-REMOVAL] Replicate rejected the request:", {
          httpStatus: created.httpStatus,
          message: created.message,
        });
        return await fail("Failed to start background removal.", "refund");
      }
      predictionId = created.id;

      // From here on the provider has accepted (and bills) the request.
      await ctx.runMutation(internal.aiOperations.markOperationProcessing, {
        operationType: "background-removal",
        operationId,
        replicateId: predictionId,
      });

      const result = await pollPrediction(replicateToken, predictionId);
      if (result.kind === "timeout" || result.kind === "poll_error") {
        if (result.kind === "poll_error") {
          console.error("[BG-REMOVAL] Status polling failed:", result.message);
        }
        await cancelPrediction(replicateToken, predictionId);
        return await fail("Background removal timed out and was canceled.", "billed");
      }
      if (result.kind === "failed") {
        const message = isModerationError(result.error)
          ? "Content moderation flagged this image. Please try a different image."
          : `Background removal failed: ${sanitizeProviderError(result.error)}.`;
        return await fail(message, "billed");
      }

      const outputUrl = extractOutputUrl(result.output);
      if (!outputUrl) {
        return await fail("Unexpected output format from Replicate.", "billed");
      }

      // The provider succeeded; failing to fetch/validate/store its output is billed.
      let storedId: Id<"_storage"> | null = null;
      let storageUrl: string | null = null;
      try {
        const downloaded = await fetchAndValidateReplicateImage(outputUrl);
        storedId = await ctx.storage.store(
          new Blob([downloaded.bytes], { type: downloaded.mimeType }),
        );
        storageUrl = await ctx.storage.getUrl(storedId);
      } catch (error) {
        console.error("[BG-REMOVAL] Failed to store result:", sanitizeErrorMessage(error));
      }
      if (!storedId || !storageUrl) {
        if (storedId) await ctx.storage.delete(storedId).catch(() => {});
        return await fail("Failed to save the background-removed image.", "billed");
      }

      // Records the output blob with the status, or deletes it if the result
      // can't be written.
      let completion: "completed" | "access_lost" | "already_terminal" | "not_found";
      try {
        completion = await ctx.runMutation(internal.aiOperations.completeOperation, {
          operationType: "background-removal",
          operationId,
          resultImageUrl: storageUrl,
          resultStorageId: storedId,
          guestKey: args.guestKey,
          editKey: args.editKey,
        });
      } catch (error) {
        await ctx.storage.delete(storedId).catch(() => {});
        throw error;
      }
      if (completion !== "completed") {
        alreadySettled = true;
        throw new ConvexError(
          completion === "access_lost"
            ? `You no longer have access to this painting, so the result was discarded. ${BILLED_FAILURE_NOTE}`
            : `This background removal was already finalized. ${BILLED_FAILURE_NOTE}`,
        );
      }

      debugLog("[BG-REMOVAL] Background removal successful");
      return {
        success: true as const,
        imageUrl: storageUrl,
        storageId: storedId,
      };
    } catch (error) {
      if (alreadySettled) {
        throw error;
      }
      const outcome = predictionId ? "billed" : "refund";
      const settled = await ctx.runMutation(internal.aiOperations.failOperation, {
        operationType: "background-removal",
        operationId,
        outcome,
        error: sanitizeErrorMessage(error, "Background removal failed"),
      });
      if (settled.status === "failed" || settled.status === "failed_billed") {
        if (predictionId) {
          await cancelPrediction(replicateToken, predictionId);
        }
        console.error("[BG-REMOVAL] Error:", sanitizeErrorMessage(error));
        const note = outcome === "billed" ? BILLED_FAILURE_NOTE : REFUNDED_FAILURE_NOTE;
        throw new ConvexError(`Failed to remove background. ${note}`);
      }
      throw error;
    }
  },
});
