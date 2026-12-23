import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { internal } from "./_generated/api";

// Pending/processing AI operations older than this are settled by the
// stale-operation sweep (the action that owned them has died).
export const STALE_OPERATION_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
// Shared total budget across all 3 AI operation tables per cron run.
export const STALE_OPERATIONS_BATCH_SIZE = 30;

// AI outputs that are not placed on the canvas within this window are deleted.
export const UNPLACED_OUTPUT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
// Shared total budget across all 3 AI operation tables per cron run.
export const OUTPUT_SWEEP_BATCH_SIZE = 40;

// Blobs older than this that nothing references are deleted by the orphan
// sweep. Comfortably longer than any in-flight window between storing a blob
// and recording its id (upload intents, AI outputs, canvas snapshots).
export const ORPHAN_BLOB_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const ORPHAN_SWEEP_BATCH_SIZE = 25;

interface StorageDeleter {
  storage: {
    delete: (storageId: Id<"_storage">) => Promise<void>;
  };
}

/**
 * Idempotently delete a Convex storage blob, ignoring already-deleted errors.
 */
export async function safeDeleteStorage(
  ctx: StorageDeleter,
  storageId: Id<"_storage"> | undefined | null,
): Promise<boolean> {
  if (!storageId) return false;
  try {
    await ctx.storage.delete(storageId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true if any live asset or operation document still references
 * `storageId`:
 * - uploaded image layers and AI image layers;
 * - upload intents that were uploaded to but not yet committed (a consumed
 *   intent's blob belongs to its uploadedImages row);
 * - AI operation outputs and temporary canvas snapshots.
 */
export async function isStorageReferenced(
  ctx: QueryCtx,
  storageId: Id<"_storage">,
): Promise<boolean> {
  const [
    uploaded,
    intent,
    aiImage,
    generatedOutput,
    canvasSnapshot,
    mergeOutput,
    removalOutput,
    url,
  ] = await Promise.all([
    ctx.db
      .query("uploadedImages")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .first(),
    ctx.db
      .query("imageUploadIntents")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .first(),
    ctx.db
      .query("aiGeneratedImages")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .first(),
    ctx.db
      .query("aiGenerations")
      .withIndex("by_generated_image", (q) => q.eq("generatedImageId", storageId))
      .first(),
    ctx.db
      .query("aiGenerations")
      .withIndex("by_canvas_snapshot", (q) => q.eq("canvasSnapshotId", storageId))
      .first(),
    ctx.db
      .query("imageMerges")
      .withIndex("by_merged_storage", (q) => q.eq("mergedImageStorageId", storageId))
      .first(),
    ctx.db
      .query("backgroundRemovals")
      .withIndex("by_result_storage", (q) => q.eq("resultStorageId", storageId))
      .first(),
    ctx.storage.getUrl(storageId),
  ]);

  if (
    uploaded ||
    (intent && intent.consumedAt === undefined) ||
    aiImage ||
    generatedOutput ||
    canvasSnapshot ||
    mergeOutput ||
    removalOutput
  ) {
    return true;
  }

  // AI layers written before storage tracking only stored the blob's URL
  if (url) {
    const legacyLayer = await ctx.db
      .query("aiGeneratedImages")
      .withIndex("by_image_url", (q) => q.eq("imageUrl", url))
      .first();
    if (legacyLayer) return true;
  }

  return false;
}

/**
 * Delete a storage blob only when no live database document references it.
 * Callers must delete or clear the referencing document first (in the same
 * mutation) so reference counting excludes the row being removed.
 */
export async function deleteStorageIfUnreferenced(
  ctx: MutationCtx,
  storageId: Id<"_storage"> | undefined | null,
): Promise<boolean> {
  if (!storageId) return false;
  if (await isStorageReferenced(ctx, storageId)) {
    return false;
  }
  return await safeDeleteStorage(ctx, storageId);
}

type AIOutputOwner =
  | { kind: "generation"; row: Doc<"aiGenerations"> }
  | { kind: "merge"; row: Doc<"imageMerges"> }
  | { kind: "removal"; row: Doc<"backgroundRemovals"> }
  // Already placed in this session: a further layer may share the blob (e.g.
  // re-placing a result from the history strip); reference counting frees it
  // when the last layer goes.
  | { kind: "layer" };

/**
 * Resolve who may hand `storageId` to a new AI layer of `sessionId`:
 * - the unplaced output of a completed generation, merge or background
 *   removal of this session (ownership then moves to the new layer); or
 * - a blob already owned by an AI layer of this session.
 * Anything else is rejected: other sessions' outputs, uploads, upload
 * intents, canvas snapshots, unattached blobs, and outputs whose layer was
 * deleted (the blob was freed with it).
 */
export async function resolveAIOutputOwner(
  ctx: QueryCtx,
  sessionId: Id<"paintingSessions">,
  storageId: Id<"_storage">,
): Promise<AIOutputOwner> {
  const denied = () => new Error("Storage object does not belong to this session");

  const storageMetadata = await ctx.db.system.get("_storage", storageId);
  if (!storageMetadata) {
    throw new Error("Storage object not found");
  }

  // Never allow attaching raw uploads, upload intents, or temporary snapshots
  const [uploaded, intent, snapshot] = await Promise.all([
    ctx.db
      .query("uploadedImages")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .first(),
    ctx.db
      .query("imageUploadIntents")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .first(),
    ctx.db
      .query("aiGenerations")
      .withIndex("by_canvas_snapshot", (q) => q.eq("canvasSnapshotId", storageId))
      .first(),
  ]);
  if (uploaded || intent || snapshot) throw denied();

  const [generations, merges, removals, layers] = await Promise.all([
    ctx.db
      .query("aiGenerations")
      .withIndex("by_generated_image", (q) => q.eq("generatedImageId", storageId))
      .collect(),
    ctx.db
      .query("imageMerges")
      .withIndex("by_merged_storage", (q) => q.eq("mergedImageStorageId", storageId))
      .collect(),
    ctx.db
      .query("backgroundRemovals")
      .withIndex("by_result_storage", (q) => q.eq("resultStorageId", storageId))
      .collect(),
    ctx.db
      .query("aiGeneratedImages")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .collect(),
  ]);

  const all = [...generations, ...merges, ...removals, ...layers];
  if (all.length === 0 || all.some((owner) => owner.sessionId !== sessionId)) throw denied();

  const generation = generations.find((g) => g.status === "completed");
  if (generation) return { kind: "generation", row: generation };
  const merge = merges.find((m) => m.status === "completed");
  if (merge) return { kind: "merge", row: merge };
  const removal = removals.find((r) => r.status === "completed");
  if (removal) return { kind: "removal", row: removal };
  if (layers.length > 0) return { kind: "layer" };
  throw denied();
}

/**
 * Move ownership of a placed output from its operation row to the new layer:
 * clear the row's output reference (and expiry) and keep only a placement
 * marker, so the history row no longer pins the blob.
 */
export async function transferAIOutputToLayer(
  ctx: MutationCtx,
  owner: AIOutputOwner,
  imageId: Id<"aiGeneratedImages">,
): Promise<void> {
  const placed = { placedImageId: imageId, placedAt: Date.now(), outputExpiresAt: undefined };
  if (owner.kind === "generation") {
    await ctx.db.patch(owner.row._id, { ...placed, generatedImageId: undefined });
  } else if (owner.kind === "merge") {
    await ctx.db.patch(owner.row._id, { ...placed, mergedImageStorageId: undefined });
  } else if (owner.kind === "removal") {
    await ctx.db.patch(owner.row._id, { ...placed, resultStorageId: undefined });
  }
}

/**
 * Cron: delete AI outputs that were never placed on the canvas (the client
 * discarded them, failed to place them, or went away) once their TTL passed.
 * Clears the output reference and deletes the blob in one transaction.
 * Shares a single per-run budget across all 3 tables and reschedules itself
 * while more expired outputs remain.
 */
export const expireUnplacedOutputs = internalMutation({
  args: {},
  returns: v.object({ expired: v.number() }),
  handler: async (ctx) => {
    const now = Date.now();
    let remaining = OUTPUT_SWEEP_BATCH_SIZE;
    let expired = 0;
    let more = false;

    if (remaining > 0) {
      const generations = await ctx.db
        .query("aiGenerations")
        .withIndex("by_output_expires", (q) => q.gt("outputExpiresAt", 0).lt("outputExpiresAt", now))
        .take(remaining + 1);
      if (generations.length > remaining) more = true;
      const batch = generations.slice(0, remaining);
      for (const row of batch) {
        await ctx.db.patch(row._id, { generatedImageId: undefined, outputExpiresAt: undefined });
        await deleteStorageIfUnreferenced(ctx, row.generatedImageId);
      }
      expired += batch.length;
      remaining -= batch.length;
    }

    if (remaining > 0) {
      const merges = await ctx.db
        .query("imageMerges")
        .withIndex("by_output_expires", (q) => q.gt("outputExpiresAt", 0).lt("outputExpiresAt", now))
        .take(remaining + 1);
      if (merges.length > remaining) more = true;
      const batch = merges.slice(0, remaining);
      for (const row of batch) {
        await ctx.db.patch(row._id, { mergedImageStorageId: undefined, outputExpiresAt: undefined });
        await deleteStorageIfUnreferenced(ctx, row.mergedImageStorageId);
      }
      expired += batch.length;
      remaining -= batch.length;
    } else {
      more = true;
    }

    if (remaining > 0) {
      const removals = await ctx.db
        .query("backgroundRemovals")
        .withIndex("by_output_expires", (q) => q.gt("outputExpiresAt", 0).lt("outputExpiresAt", now))
        .take(remaining + 1);
      if (removals.length > remaining) more = true;
      const batch = removals.slice(0, remaining);
      for (const row of batch) {
        await ctx.db.patch(row._id, { resultStorageId: undefined, outputExpiresAt: undefined });
        await deleteStorageIfUnreferenced(ctx, row.resultStorageId);
      }
      expired += batch.length;
    } else {
      more = true;
    }

    if (more) {
      await ctx.scheduler.runAfter(0, internal.storageLifecycle.expireUnplacedOutputs, {});
    }
    return { expired };
  },
});

/**
 * Cron backstop for blobs no code path got to delete: a blob stored right
 * before an action died (before its id was recorded), uploads that were never
 * committed, and blobs from before storage tracking. Paginates `_storage`
 * oldest first with Convex cursors (so same-millisecond blobs across batch
 * boundaries are never skipped) and deletes every blob older than
 * ORPHAN_BLOB_TTL_MS that isStorageReferenced says nothing references; the
 * check and delete run in the same transaction.
 */
export const sweepOrphanedStorage = internalMutation({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
    cutoff: v.optional(v.number()),
  },
  returns: v.object({ scanned: v.number(), deleted: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const cutoff = args.cutoff ?? Date.now() - ORPHAN_BLOB_TTL_MS;
    const page = await ctx.db.system
      .query("_storage")
      .withIndex("by_creation_time", (q) => q.lt("_creationTime", cutoff))
      .paginate({ numItems: ORPHAN_SWEEP_BATCH_SIZE, cursor: args.cursor ?? null });

    let deleted = 0;
    for (const blob of page.page) {
      if (await isStorageReferenced(ctx, blob._id)) continue;
      if (await safeDeleteStorage(ctx, blob._id)) deleted += 1;
    }

    const done = page.isDone;
    if (!done) {
      await ctx.scheduler.runAfter(0, internal.storageLifecycle.sweepOrphanedStorage, {
        cursor: page.continueCursor,
        cutoff,
      });
    }
    return { scanned: page.page.length, deleted, done };
  },
});
