import { v } from "convex/values";
import { action, query } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { canReadSession } from "./sessionAuth";
import { isPromptTooLong, MAX_PROMPT_LENGTH } from "./tokenPolicy";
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

// Verbose logging of prompts and image-data samples is a privacy concern in
// shared logs; opt in with AI_GEN_DEBUG=true on the deployment.
const AI_GEN_DEBUG = process.env.AI_GEN_DEBUG === "true";
function debugLog(...args: unknown[]) {
  if (AI_GEN_DEBUG) console.log(...args);
}

// Main action to generate image using Replicate
export const generateImage = action({
  args: {
    sessionId: v.id("paintingSessions"),
    prompt: v.string(),
    imageData: v.string(), // base64 data URL (PNG, JPEG, or WebP)
    weight: v.optional(v.number()), // Optional weight parameter (0-1)
    canvasWidth: v.optional(v.number()),
    canvasHeight: v.optional(v.number()),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ success: boolean; imageUrl?: string; storageId?: Id<"_storage">; error?: string }> => {
    debugLog("[AI-GEN] generateImage action called with prompt length:", args.prompt.length);
    debugLog("[AI-GEN] Weight parameter (UI):", args.weight ?? 0.85);
    debugLog("[AI-GEN] Image data length:", args.imageData.length);

    const prompt = args.prompt.trim();
    if (!prompt) {
      return { success: false, error: "Please enter a prompt." };
    }
    if (isPromptTooLong(args.prompt) || isPromptTooLong(prompt)) {
      return { success: false, error: `Prompt is too long (max ${MAX_PROMPT_LENGTH} characters).` };
    }

    const rawWeight = args.weight ?? 0.85;
    if (!Number.isFinite(rawWeight) || rawWeight < 0 || rawWeight > 1) {
      return { success: false, error: "Weight must be a number between 0 and 1." };
    }
    const weight = Math.min(1, Math.max(0, rawWeight));

    if (
      (args.canvasWidth !== undefined &&
        (!Number.isFinite(args.canvasWidth) || args.canvasWidth <= 0)) ||
      (args.canvasHeight !== undefined &&
        (!Number.isFinite(args.canvasHeight) || args.canvasHeight <= 0))
    ) {
      return { success: false, error: "Canvas dimensions must be positive numbers." };
    }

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
      return { success: false, error: "Please sign in to use AI generation." };
    }
    if (access.status !== "ok") {
      return { success: false, error: "Unauthorized" };
    }

    // Validate image payload strictly before reserving tokens or calling Replicate.
    const validatedImage = validateImageDataUrl(args.imageData);
    if (!validatedImage.ok) {
      return { success: false, error: validatedImage.error };
    }

    // Get Replicate API token from environment before reserving tokens
    const replicateToken = process.env.REPLICATE_API_TOKEN;
    if (!replicateToken) {
      console.error("[AI-GEN] REPLICATE_API_TOKEN not configured");
      return { success: false, error: "AI generation not configured" };
    }

    // Insert the operation row and reserve 1 token atomically BEFORE any
    // provider spending. Users without tokens never get a row.
    const begin = await ctx.runMutation(internal.aiOperations.beginOperation, {
      sessionId: args.sessionId,
      guestKey: args.guestKey,
      editKey: args.editKey,
      operation: { type: "ai-generation", prompt, provider: "replicate" },
    });
    if (begin.status !== "ok") {
      return { success: false, error: beginErrorMessage(begin.status) };
    }
    const generationId = begin.operationId;

    const fail = async (error: string, outcome: "refund" | "billed") => {
      await ctx.runMutation(internal.aiOperations.failOperation, {
        operationType: "ai-generation",
        operationId: generationId,
        outcome,
        error,
      });
      const note = outcome === "billed" ? BILLED_FAILURE_NOTE : REFUNDED_FAILURE_NOTE;
      return { success: false as const, error: `${error} ${note}` };
    };

    let predictionId: string | null = null;
    try {
      // Store the validated canvas image so Replicate can fetch it by URL
      let imageUrl: string;
      let snapshotId: Id<"_storage"> | null = null;
      let snapshotRecorded = false;
      try {
        snapshotId = await ctx.storage.store(
          new Blob([validatedImage.value.bytes], { type: validatedImage.value.mimeType }),
        );
        // Track the snapshot on the row before anything else can fail: the
        // row's terminal transition (or the stale sweep) deletes it.
        const recorded = await ctx.runMutation(internal.aiOperations.recordCanvasSnapshot, {
          operationId: generationId,
          storageId: snapshotId,
        });
        snapshotRecorded = true;
        if (!recorded) throw new Error("Operation is no longer pending");
        const url = await ctx.storage.getUrl(snapshotId);
        if (!url) throw new Error("Failed to get storage URL");
        imageUrl = url;
        debugLog("[AI-GEN] Canvas image stored");
      } catch (error) {
        if (snapshotId && !snapshotRecorded) {
          await ctx.storage.delete(snapshotId).catch(() => {});
        }
        console.error("[AI-GEN] Failed to store canvas image:", sanitizeErrorMessage(error));
        return await fail("Failed to store canvas image.", "refund");
      }

      // Calculate aspect ratio from canvas dimensions
      let aspectRatio = "1:1"; // default
      if (args.canvasWidth && args.canvasHeight) {
        const ratio = args.canvasWidth / args.canvasHeight;
        // Map to closest supported aspect ratio
        if (ratio < 0.6) aspectRatio = "9:16";
        else if (ratio < 0.8) aspectRatio = "2:3";
        else if (ratio < 1.2) aspectRatio = "1:1";
        else if (ratio < 1.5) aspectRatio = "3:2";
        else aspectRatio = "16:9";
      }

      // Get model version from environment or use default
      const modelVersion =
        process.env.REPLICATE_MODEL_VERSION ||
        "15589a1a9e6b240d246752fc688267b847db4858910cc390794703384b6a5443";

      const created = await createPrediction(replicateToken, {
        version: modelVersion, // Flux Kontext Pro version
        input: {
          prompt,
          input_image: imageUrl, // Use input_image as per Replicate API
          aspect_ratio: aspectRatio,
          output_format: "png",
          safety_tolerance: 2, // Limited to 2 when using input images
          weight: weight * 2, // Map 0-1 range to 0-2 for Replicate
        },
      });
      if (created.kind === "rejected") {
        console.error("[AI-GEN] Replicate rejected the request:", {
          httpStatus: created.httpStatus,
          message: created.message,
        });
        return await fail("Failed to start AI generation.", "refund");
      }
      predictionId = created.id;
      debugLog("[AI-GEN] Created prediction:", predictionId);

      // From here on the provider has accepted (and bills) the request.
      await ctx.runMutation(internal.aiOperations.markOperationProcessing, {
        operationType: "ai-generation",
        operationId: generationId,
        replicateId: predictionId,
      });

      const result = await pollPrediction(replicateToken, predictionId);
      if (result.kind === "timeout" || result.kind === "poll_error") {
        if (result.kind === "poll_error") {
          console.error("[AI-GEN] Status polling failed:", result.message);
        }
        await cancelPrediction(replicateToken, predictionId);
        return await fail("Generation timed out and was canceled.", "billed");
      }
      if (result.kind === "failed") {
        const message = isModerationError(result.error)
          ? "Content moderation flagged this request. Please try a different prompt."
          : `Generation failed: ${sanitizeProviderError(result.error)}.`;
        return await fail(message, "billed");
      }

      const outputImageUrl = extractOutputUrl(result.output);
      if (!outputImageUrl) {
        console.error("[AI-GEN] Unexpected output format from Replicate");
        return await fail("Replicate returned an invalid result.", "billed");
      }

      // Download & validate into Convex storage so the result URL doesn't
      // expire and non-image payloads cannot be served. The provider already
      // billed this request, so a storage failure is failed_billed.
      let finalUrl: string | null = null;
      let storedId: Id<"_storage"> | null = null;
      try {
        const downloaded = await fetchAndValidateReplicateImage(outputImageUrl);
        storedId = await ctx.storage.store(
          new Blob([downloaded.bytes], { type: downloaded.mimeType }),
        );
        finalUrl = await ctx.storage.getUrl(storedId);
      } catch (error) {
        console.error("[AI-GEN] Error storing image:", sanitizeErrorMessage(error));
      }
      if (!storedId || !finalUrl) {
        if (storedId) await ctx.storage.delete(storedId).catch(() => {});
        return await fail("Failed to save the generated image.", "billed");
      }

      // Records the output blob and releases the canvas snapshot in one
      // transaction; deletes the output itself if the result isn't written.
      let completion: "completed" | "access_lost" | "already_terminal" | "not_found";
      try {
        completion = await ctx.runMutation(internal.aiOperations.completeOperation, {
          operationType: "ai-generation",
          operationId: generationId,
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
              : `This generation was already finalized. ${BILLED_FAILURE_NOTE}`,
        };
      }

      return { success: true, imageUrl: finalUrl, storageId: storedId };
    } catch (error) {
      console.error("[AI-GEN] AI generation error:", sanitizeErrorMessage(error));
      if (predictionId) await cancelPrediction(replicateToken, predictionId);
      return await fail(
        "An error occurred during generation.",
        predictionId ? "billed" : "refund",
      );
    }
  },
});

// Query to get recent completed AI generations for a session (newest first)
export const getSessionGenerations = query({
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
    // Query only completed generations via composite index so failed/moderated
    // rows don't waste read quota or crowd out usable results.
    const RESULT_LIMIT = 10;
    const CHUNK_SIZE = 25;
    const MAX_SCANNED = 100;
    const resolveGeneration = async (g: Doc<"aiGenerations">) => {
      let storageId = g.generatedImageId;
      if (!storageId && g.placedImageId) {
        const layer = await ctx.db.get(g.placedImageId);
        if (layer && layer.sessionId === args.sessionId) storageId = layer.storageId;
      }
      if (!storageId) return null;
      const url = await ctx.storage.getUrl(storageId);
      if (!url) return null;
      return {
        _id: g._id,
        prompt: g.prompt,
        resultImageUrl: url,
        // The blob to hand to addAIGeneratedImage when re-placing this result
        generatedImageId: storageId,
        provider: g.provider,
        createdAt: g.createdAt,
      };
    };
    type ResolvedGeneration = NonNullable<Awaited<ReturnType<typeof resolveGeneration>>>;

    // Stream the index in chunks (resolved in parallel) until 10 usable results
    // are found, so a run of freed outputs can't hide older valid ones. Bounded
    // by MAX_SCANNED to cap reads.
    const results: ResolvedGeneration[] = [];
    let chunk: Doc<"aiGenerations">[] = [];
    let scanned = 0;
    const flush = async () => {
      const resolved = await Promise.all(chunk.map(resolveGeneration));
      chunk = [];
      for (const r of resolved) {
        if (r && results.length < RESULT_LIMIT) results.push(r);
      }
    };
    for await (const g of ctx.db
      .query("aiGenerations")
      .withIndex("by_session_status", (q) =>
        q.eq("sessionId", args.sessionId).eq("status", "completed"),
      )
      .order("desc")) {
      chunk.push(g);
      scanned++;
      if (chunk.length === CHUNK_SIZE) {
        await flush();
        if (results.length >= RESULT_LIMIT) break;
      }
      if (scanned >= MAX_SCANNED) break;
    }
    if (chunk.length > 0 && results.length < RESULT_LIMIT) await flush();
    return results;
  },
});
