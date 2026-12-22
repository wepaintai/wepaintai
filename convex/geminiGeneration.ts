import { v } from "convex/values";
import { action } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { beginErrorMessage } from "./aiOperations";
import { isPromptTooLong, MAX_PROMPT_LENGTH } from "./tokenPolicy";
import {
  BILLED_FAILURE_NOTE,
  decodeAndValidateBase64Image,
  fetchWithTimeout,
  GEMINI_FETCH_TIMEOUT_MS,
  REFUNDED_FAILURE_NOTE,
  sanitizeErrorMessage,
  validateImageDataUrl,
} from "./replicate";

const AI_GEN_DEBUG = process.env.AI_GEN_DEBUG === "true";
function debugLog(...args: unknown[]) {
  if (AI_GEN_DEBUG) console.log(...args);
}

// Generate an image using Gemini (default: gemini-2.5-flash-image-preview)
export const generateImage = action({
  args: {
    sessionId: v.id("paintingSessions"),
    prompt: v.string(),
    imageData: v.string(), // base64 image data URL (PNG, JPEG, or WebP)
    canvasWidth: v.optional(v.number()),
    canvasHeight: v.optional(v.number()),
    guestKey: v.optional(v.string()),
    editKey: v.optional(v.string()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ success: boolean; imageUrl?: string; storageId?: Id<"_storage">; error?: string }> => {
    const prompt = args.prompt.trim();
    if (!prompt) {
      return { success: false, error: "Please enter a prompt." };
    }
    if (isPromptTooLong(args.prompt) || isPromptTooLong(prompt)) {
      return { success: false, error: `Prompt is too long (max ${MAX_PROMPT_LENGTH} characters).` };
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

    // Validate image payload strictly before reserving tokens or calling Gemini.
    const validatedImage = validateImageDataUrl(args.imageData);
    if (!validatedImage.ok) {
      return { success: false, error: validatedImage.error };
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      console.error("[GEMINI] GEMINI_API_KEY not configured");
      return { success: false, error: "AI generation not configured" };
    }

    // Insert the operation row and reserve 1 token atomically BEFORE calling Gemini
    const begin = await ctx.runMutation(internal.aiOperations.beginOperation, {
      sessionId: args.sessionId,
      guestKey: args.guestKey,
      editKey: args.editKey,
      operation: { type: "ai-generation", prompt, provider: "gemini" },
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

    let billed = false;
    try {
      // Build request body for native image editing (image + text parts)
      const body = {
        contents: [
          {
            role: "user",
            parts: [
              {
                inline_data: {
                  mime_type: validatedImage.value.mimeType,
                  data: validatedImage.value.base64,
                },
              },
              { text: prompt },
            ],
          },
        ],
      };

      const model = (process.env.GEMINI_MODEL || "gemini-2.5-flash-image-preview").trim();
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      debugLog("[GEMINI] Invoking model:", model);

      // Mark the row in flight before the provider call: if this action dies
      // mid-request, a stale-operation sweep must treat it as possibly billed.
      // Explicit rejections below still refund (failOperation works from here).
      await ctx.runMutation(internal.aiOperations.markOperationProcessing, {
        operationType: "ai-generation",
        operationId: generationId,
      });

      let response: Response;
      try {
        response = await fetchWithTimeout(
          endpoint,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey,
            },
            body: JSON.stringify(body),
          },
          GEMINI_FETCH_TIMEOUT_MS,
        );
      } catch (error) {
        // Network failure or timeout before Gemini accepted the request: not billed.
        const isTimeout = error instanceof Error && error.name === "AbortError";
        console.error("[GEMINI] Request error:", sanitizeErrorMessage(error));
        return await fail(
          isTimeout ? "AI generation timed out." : "Failed to reach the AI provider.",
          "refund",
        );
      }

      if (!response.ok) {
        // Gemini rejected the request (4xx validation/quota, 5xx): not billed.
        const errorText = await response.text().catch(() => "");
        console.error("[GEMINI] API error:", {
          status: response.status,
          message: sanitizeErrorMessage(errorText, `HTTP ${response.status}`),
        });
        return await fail("Failed to start AI generation.", "refund");
      }

      // Gemini answered 200: the call was billed from here on.
      billed = true;

      let imageBase64: string | null = null;
      const json = (await response.json()) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{
              inlineData?: { data?: unknown };
              inline_data?: { data?: unknown };
            }>;
          };
        }>;
      };
      const parts = json?.candidates?.[0]?.content?.parts || [];
      for (const part of parts) {
        const inlineData = part?.inlineData || part?.inline_data;
        if (typeof inlineData?.data === "string" && inlineData.data.length > 0) {
          imageBase64 = inlineData.data;
          break;
        }
      }

      if (!imageBase64) {
        console.error("[GEMINI] No image data in response");
        return await fail(
          "Gemini did not return an image (it may have replied with text only). Try rephrasing your prompt as an image edit.",
          "billed",
        );
      }

      // Validate response image bytes under a hard byte cap and store with
      // the server-decoded MIME type.
      const decoded = decodeAndValidateBase64Image(imageBase64);
      let storageId: Id<"_storage"> | null = null;
      let storageUrl: string | null = null;
      try {
        storageId = await ctx.storage.store(
          new Blob([decoded.bytes], { type: decoded.mimeType }),
        );
        storageUrl = await ctx.storage.getUrl(storageId);
      } catch (error) {
        console.error("[GEMINI] Error storing image:", sanitizeErrorMessage(error));
      }

      if (!storageId || !storageUrl) {
        if (storageId) await ctx.storage.delete(storageId).catch(() => {});
        return await fail("Failed to store generated image.", "billed");
      }

      // Records the output blob with the status, or deletes it if the result
      // can't be written.
      let completion: "completed" | "access_lost" | "already_terminal" | "not_found";
      try {
        completion = await ctx.runMutation(internal.aiOperations.completeOperation, {
          operationType: "ai-generation",
          operationId: generationId,
          resultImageUrl: storageUrl,
          resultStorageId: storageId,
          guestKey: args.guestKey,
          editKey: args.editKey,
        });
      } catch (error) {
        await ctx.storage.delete(storageId).catch(() => {});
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

      return { success: true, imageUrl: storageUrl, storageId };
    } catch (error) {
      console.error("[GEMINI] Generation error:", sanitizeErrorMessage(error));
      return await fail(
        billed
          ? "An error occurred while processing the AI result."
          : "An error occurred during generation.",
        billed ? "billed" : "refund",
      );
    }
  },
});
