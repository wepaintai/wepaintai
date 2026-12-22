import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// Lifecycle of a token-billed AI operation row (aiGenerations, imageMerges,
// backgroundRemovals). `failed` means the token was refunded; `failed_billed`
// means the provider had already accepted (and billed) the request, so the
// token was intentionally not refunded.
export const aiOperationStatus = v.union(
  v.literal("pending"),
  v.literal("processing"),
  v.literal("completed"),
  v.literal("failed"),
  v.literal("failed_billed"),
);

// Strict WebRTC signaling payload validators (SDP offer/answer or ICE candidate).
export const webrtcSdpData = v.object({
  type: v.union(v.literal("offer"), v.literal("answer")),
  sdp: v.string(),
});

export const webrtcIceCandidateData = v.object({
  candidate: v.string(),
  sdpMid: v.optional(v.union(v.string(), v.null())),
  sdpMLineIndex: v.optional(v.union(v.number(), v.null())),
  usernameFragment: v.optional(v.union(v.string(), v.null())),
});

export const webrtcSignalData = v.union(
  webrtcSdpData,
  webrtcIceCandidateData,
);

const schema = defineSchema({
  paintingSessions: defineTable({
    name: v.optional(v.string()),
    createdBy: v.optional(v.id("users")),
    guestOwnerKey: v.optional(v.string()),
    // Secret collaboration capability token; grants read+edit (never owner) access.
    // Separate from isPublic, which grants read-only public viewing.
    editKey: v.optional(v.string()),
    isPublic: v.boolean(),
    canvasWidth: v.number(),
    canvasHeight: v.number(),
    backgroundImage: v.optional(v.string()),
    strokeCounter: v.number(), // For ordering strokes globally
    paintLayerOrder: v.optional(v.number()), // Order of the paint layer
    paintLayerVisible: v.optional(v.boolean()), // Visibility of the paint layer
    thumbnailUrl: v.optional(v.string()), // Thumbnail for library view
    lastModified: v.optional(v.number()), // Last modification timestamp
    // Undo/redo optimization: track last few stroke orders for quick access
    recentStrokeOrders: v.optional(v.array(v.number())), // Last 10 stroke orders for quick undo
    recentStrokeIds: v.optional(v.array(v.id("strokes"))), // Last 10 stroke IDs for instant undo
    deletedStrokeCount: v.optional(v.number()), // Count of deleted strokes for quick redo check
    lastDeletedStrokeOrder: v.optional(v.number()), // Order of the last deleted stroke for quick redo
    // Last action metadata (e.g. for undoing a Clear)
    lastAction: v.optional(v.string()), // e.g., 'clear'
    lastClearBatchId: v.optional(v.string()),
    // Linear undo history. Clears that are applied (and therefore undoable),
    // oldest first; `order` is the strokeOrder slot the clear occupies.
    clearHistory: v.optional(v.array(v.object({
      batchId: v.string(),
      order: v.number(),
    }))),
    // Redo stack (top = last element). "stroke" entries reference the
    // deletedStrokes row holding the undone stroke; "clear" entries reference
    // the clear batch id to re-apply. Any new stroke or clear empties it.
    redoStack: v.optional(v.array(v.object({
      kind: v.union(v.literal("stroke"), v.literal("clear")),
      ref: v.string(),
      order: v.number(),
    }))),
    // AI generation prompts history
    aiPrompts: v.optional(v.array(v.string())), // Array of unique prompts used in this session
    // Soft delete: set when the owner deletes the session; hard-deleted by a
    // cron after a grace window. Unset means the session is live.
    deletedAt: v.optional(v.number()),
    // Set when the purge cron starts hard-deleting a session whose grace
    // window passed; from then on it can no longer be restored.
    purgeStartedAt: v.optional(v.number()),
    // Round-robin position in the purge queue (lowest goes next), so one huge
    // session can't starve the others.
    purgeTurn: v.optional(v.number()),
  }).index("by_creator", ["createdBy"])
    .index("by_creator_deleted", ["createdBy", "deletedAt"])
    .index("by_public_deleted", ["isPublic", "deletedAt"])
    .index("by_deleted", ["deletedAt"])
    .index("by_purge_started_deleted", ["purgeStartedAt", "deletedAt"])
    .index("by_purge_turn", ["purgeTurn"]),

  strokes: defineTable({
    sessionId: v.id("paintingSessions"),
    layerId: v.optional(v.union(v.id("paintLayers"), v.id("uploadedImages"), v.id("aiGeneratedImages"))), // Reference to paint, uploaded image, or AI image layer
    userId: v.optional(v.id("users")),
    userColor: v.string(), // For anonymous users
    points: v.array(v.object({
      x: v.number(),
      y: v.number(),
      pressure: v.optional(v.number()),
    })),
    brushColor: v.string(),
    brushSize: v.number(),
    opacity: v.number(),
    strokeOrder: v.number(), // For ordering strokes
    isEraser: v.optional(v.boolean()), // True if this stroke is an eraser stroke
    colorMode: v.optional(v.union(v.literal("solid"), v.literal("rainbow"))), // Color mode for special effects
    // Coordinate space for strokes on transformed image/AI-image layers:
    // "layer" = Group-local coordinates; unset/"stage" = legacy stage coordinates.
    coordSpace: v.optional(v.union(v.literal("stage"), v.literal("layer"))),
  }).index("by_session", ["sessionId", "strokeOrder"]) 
    .index("by_layer", ["sessionId", "layerId", "strokeOrder"]) 
    .index("by_user", ["userId"]),

  userPresence: defineTable({
    sessionId: v.id("paintingSessions"),
    userId: v.optional(v.id("users")),
    guestId: v.optional(v.string()), // Stable per-browser id so guests don't collide on userId=undefined
    userColor: v.string(),
    userName: v.string(),
    cursorX: v.number(),
    cursorY: v.number(),
    isDrawing: v.boolean(),
    currentTool: v.string(),
    lastSeen: v.number(),
    // Secret issued to the presence owner at join; authorizes the
    // unauthenticated sendBeacon leave. Never returned to other clients.
    leaveToken: v.optional(v.string()),
  }).index("by_session", ["sessionId"])
    .index("by_session_last_seen", ["sessionId", "lastSeen"])
    .index("by_last_seen", ["lastSeen"])
    .index("by_user_session", ["userId", "sessionId"])
    .index("by_guest_session", ["guestId", "sessionId"]),

  liveStrokes: defineTable({
    sessionId: v.id("paintingSessions"),
    userId: v.optional(v.id("users")),
    guestId: v.optional(v.string()), // Stable per-browser id so guests don't collide on userId=undefined
    userColor: v.string(),
    userName: v.string(),
    points: v.array(v.object({
      x: v.number(),
      y: v.number(),
      pressure: v.optional(v.number()),
    })),
    brushColor: v.string(),
    brushSize: v.number(),
    opacity: v.number(),
    colorMode: v.optional(v.union(v.literal("solid"), v.literal("rainbow"))), // Color mode for special effects
    lastUpdated: v.number(),
  }).index("by_session", ["sessionId"])
    .index("by_session_last_updated", ["sessionId", "lastUpdated"])
    .index("by_last_updated", ["lastUpdated"])
    .index("by_user_session", ["userId", "sessionId"])
    .index("by_guest_session", ["guestId", "sessionId"]),

  users: defineTable({
    // Better Auth user id (identity.subject)
    authId: v.optional(v.string()),

    // Vestigial Clerk user ID from before the Better Auth migration.
    // Old rows keep it; new rows never set it.
    clerkId: v.optional(v.string()),

    // User profile fields
    name: v.optional(v.string()),
    email: v.optional(v.string()),
    
    // Token system
    tokens: v.optional(v.number()), // Current token balance
    lifetimeTokensUsed: v.optional(v.number()), // Total tokens ever used
    
    // Timestamps
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),
  }).index("by_clerk_id", ["clerkId"])
    .index("by_auth_id", ["authId"]),

  viewerStates: defineTable({
    sessionId: v.id("paintingSessions"),
    // Using string for client-generated ID. If proper auth is added, 
    // this could be v.id("users") or a stable user identifier.
    viewerId: v.string(), 
    lastAckedStrokeOrder: v.number(),
  })
  .index("by_session_viewer", ["sessionId", "viewerId"]),

  // WebRTC signaling messages (ephemeral)
  webrtcSignals: defineTable({
    sessionId: v.id("paintingSessions"),
    fromPeerId: v.string(),
    toPeerId: v.string(),
    type: v.union(v.literal("offer"), v.literal("answer"), v.literal("ice-candidate")),
    // Kept as v.any() on this ephemeral table so pre-deploy/in-flight rows never
    // abort schema pushes; sendSignal and getSignals enforce strict webrtcSignalData.
    data: v.any(),
    timestamp: v.number(),
  })
  .index("by_session_to", ["sessionId", "toPeerId"])
  .index("by_session_to_timestamp", ["sessionId", "toPeerId", "timestamp"])
  .index("by_session_from", ["sessionId", "fromPeerId"])
  .index("by_timestamp", ["timestamp"]),

  // Uploaded images for sessions
  uploadedImages: defineTable({
    sessionId: v.id("paintingSessions"),
    userId: v.optional(v.id("users")),
    storageId: v.id("_storage"),
    filename: v.string(),
    mimeType: v.string(),
    width: v.number(),
    height: v.number(),
    x: v.number(),
    y: v.number(),
    // Legacy uniform scale. New fields below support non-uniform scaling.
    scale: v.number(),
    scaleX: v.optional(v.number()),
    scaleY: v.optional(v.number()),
    rotation: v.number(),
    opacity: v.number(),
    layerOrder: v.number(),
  }).index("by_session", ["sessionId", "layerOrder"]) 
    .index("by_user", ["userId"])
    .index("by_storage", ["storageId"]),

  // Single-use upload intents. The bytes are POSTed to the `/uploads/image`
  // HTTP action with the intent's secret upload token; that action validates
  // and stores them and records `storageId` (plus the decoded metadata) here
  // in one step, so a committed image can only ever reference a blob that was
  // uploaded through this intent.
  imageUploadIntents: defineTable({
    sessionId: v.id("paintingSessions"),
    userId: v.optional(v.id("users")),
    createdAt: v.number(),
    expiresAt: v.number(),
    consumedAt: v.optional(v.number()),
    storageId: v.optional(v.id("_storage")),
    // SHA-256 (hex) of the upload token returned once by createUploadIntent.
    // Optional only for intents created by the pre-token flow, which can no
    // longer be uploaded to.
    uploadTokenHash: v.optional(v.string()),
    // SHA-256 (hex) of the session editKey when the intent was authorized via
    // an edit link (non-owner). Re-checked at upload time so rotating/revoking
    // the link immediately blocks pending uploads.
    editKeyHash: v.optional(v.string()),
    // Rate-limit bucket: "user:<id>", "guest:<sessionId>" or "anon:<sessionId>"
    rateKey: v.optional(v.string()),
    // Server-decoded metadata of the uploaded blob, recorded with storageId
    uploadedAt: v.optional(v.number()),
    mimeType: v.optional(v.string()),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
    // Set when the cleanup cron deleted the blob of an expired, unconsumed intent
    abandonedAt: v.optional(v.number()),
  }).index("by_expires", ["expiresAt"])
    .index("by_session", ["sessionId"])
    .index("by_open_expires", ["consumedAt", "expiresAt"])
    .index("by_rate_key", ["rateKey", "createdAt"])
    .index("by_storage", ["storageId"]),

  // AI generation requests and results
  aiGenerations: defineTable({
    sessionId: v.id("paintingSessions"),
    userId: v.optional(v.string()), // User identity subject
    prompt: v.optional(v.string()), // Made optional to handle existing data
    status: aiOperationStatus,
    error: v.optional(v.string()),
    errorType: v.optional(v.string()), // Added missing field
    resultImageUrl: v.optional(v.string()),
    replicateId: v.optional(v.string()),
    provider: v.optional(v.union(v.literal("replicate"), v.literal("gemini"))),
    createdAt: v.number(),
    // Fields from existing data
    canvasSnapshotId: v.optional(v.id("_storage")),
    canvasHash: v.optional(v.string()), // Added missing field
    generatedImageId: v.optional(v.id("_storage")), // Unplaced output blob
    // Set once the output was placed on the canvas: ownership of the blob
    // moved to that aiGeneratedImages row and the output reference was cleared
    // (kept as history so the result can't be claimed again elsewhere).
    placedImageId: v.optional(v.id("aiGeneratedImages")),
    placedAt: v.optional(v.number()),
    // An output still unplaced at this time is deleted by the output sweep.
    outputExpiresAt: v.optional(v.number()),
    completedAt: v.optional(v.number()),
    processingStartedAt: v.optional(v.number()),
    processingDuration: v.optional(v.number()), // Added missing field
    strokeCount: v.optional(v.number()),
    metadata: v.optional(v.object({
      strength: v.optional(v.number()),
      style: v.optional(v.string()),
    })),
  }).index("by_session", ["sessionId"])
    .index("by_session_status", ["sessionId", "status"])
    .index("by_generated_image", ["generatedImageId"])
    .index("by_canvas_snapshot", ["canvasSnapshotId"])
    .index("by_status_created", ["status", "createdAt"])
    .index("by_user_status_created", ["userId", "status", "createdAt"])
    .index("by_output_expires", ["outputExpiresAt"]),

  // AI-generated image layers. `storageId` is the backing Convex blob this
  // layer owns (rows written before storage tracking only have `imageUrl`).
  aiGeneratedImages: defineTable({
    sessionId: v.id("paintingSessions"),
    imageUrl: v.string(),
    storageId: v.optional(v.id("_storage")),
    width: v.number(),
    height: v.number(),
    x: v.number(),
    y: v.number(),
    // Legacy uniform scale. New fields below support non-uniform scaling.
    scale: v.number(),
    scaleX: v.optional(v.number()),
    scaleY: v.optional(v.number()),
    rotation: v.number(),
    opacity: v.number(),
    layerOrder: v.number(),
    createdAt: v.number(),
  }).index("by_session", ["sessionId", "layerOrder"])
    .index("by_storage", ["storageId"])
    // Layers written before storage tracking reference their blob only by URL
    .index("by_image_url", ["imageUrl"]),

  // Deleted strokes for undo/redo functionality
  deletedStrokes: defineTable({
    sessionId: v.id("paintingSessions"),
    layerId: v.optional(v.union(v.id("paintLayers"), v.id("uploadedImages"), v.id("aiGeneratedImages"))), // Reference to paint, uploaded image, or AI image layer
    userId: v.optional(v.id("users")),
    userColor: v.string(),
    points: v.array(v.object({
      x: v.number(),
      y: v.number(),
      pressure: v.optional(v.number()),
    })),
    brushColor: v.string(),
    brushSize: v.number(),
    opacity: v.number(),
    strokeOrder: v.number(),
    isEraser: v.optional(v.boolean()),
    colorMode: v.optional(v.union(v.literal("solid"), v.literal("rainbow"))), // Color mode for special effects
    coordSpace: v.optional(v.union(v.literal("stage"), v.literal("layer"))),
    deletedAt: v.number(),
    // Optional: groups strokes deleted as part of a clear action
    clearBatchId: v.optional(v.string()),
  }).index("by_session_deleted", ["sessionId", "deletedAt"])
    .index("by_session_layer_deleted", ["sessionId", "layerId", "deletedAt"])
    .index("by_session_stroke", ["sessionId", "strokeOrder"])
    .index("by_session_clear_batch", ["sessionId", "clearBatchId"]),

  // Paint layers for multi-layer painting support
  paintLayers: defineTable({
    sessionId: v.id("paintingSessions"),
    name: v.string(),
    layerOrder: v.number(),
    visible: v.boolean(),
    opacity: v.number(),
    // Transform (optional for backward compatibility)
    x: v.optional(v.number()),
    y: v.optional(v.number()),
    // Legacy uniform scale. New fields below support non-uniform scaling.
    scale: v.optional(v.number()),
    scaleX: v.optional(v.number()),
    scaleY: v.optional(v.number()),
    rotation: v.optional(v.number()),
    createdBy: v.optional(v.id("users")),
    createdAt: v.number(),
  }).index("by_session", ["sessionId", "layerOrder"]) 
    .index("by_user", ["createdBy"]),

  // Token transactions
  tokenTransactions: defineTable({
    userId: v.id("users"),
    operationKey: v.optional(v.string()),
    type: v.union(v.literal("initial"), v.literal("purchase"), v.literal("usage"), v.literal("refund")),
    amount: v.number(), // Positive for credits, negative for usage
    balance: v.number(), // Balance after transaction
    description: v.string(),
    metadata: v.optional(v.object({
      polarCheckoutId: v.optional(v.string()),
      polarProductId: v.optional(v.string()),
      aiGenerationId: v.optional(v.id("aiGenerations")),
      backgroundRemovalId: v.optional(v.string()),
      imageMergeId: v.optional(v.id("imageMerges")),
      sessionId: v.optional(v.string()),
      targetLayerId: v.optional(v.string()),
    })),
    createdAt: v.number(),
  }).index("by_user", ["userId", "createdAt"])
    .index("by_user_operation", ["userId", "operationKey"]),

  // Polar purchase records
  polarPurchases: defineTable({
    userId: v.id("users"),
    checkoutId: v.string(),
    // Optional so existing rows can deploy; new checkouts always store a key.
    packageKey: v.optional(v.union(v.literal("50_tokens"), v.literal("125_tokens"))),
    productId: v.string(),
    productName: v.string(),
    amount: v.number(), // Amount in cents
    currency: v.string(),
    tokens: v.number(), // Number of tokens purchased
    status: v.union(v.literal("pending"), v.literal("completed"), v.literal("failed")),
    createdAt: v.number(),
    completedAt: v.optional(v.number()),
    // Unchecked rows (including legacy purchases) are due based on createdAt.
    nextCheckAt: v.optional(v.number()),
    // First verified order.paid delivery starts a separate, bounded retry window.
    paidSignalAt: v.optional(v.number()),
    // Why a purchase left `pending` without completing. `failed` is not
    // terminal: a later validated `succeeded` checkout still completes it.
    failureReason: v.optional(
      v.union(
        v.literal("checkout_failed"),
        v.literal("checkout_expired"),
        v.literal("validation_rejected"),
        v.literal("reconcile_timeout")
      )
    ),
    failedAt: v.optional(v.number()),
    // Cumulative refund tracking for escalating partial -> full Polar refunds.
    refundedAmount: v.optional(v.number()),
    refundedTargetTokens: v.optional(v.number()),
  }).index("by_user", ["userId"])
    .index("by_checkout", ["checkoutId"])
    .index("by_status_next_check_created", ["status", "nextCheckAt", "createdAt"]),

  // User-level AI prompts history
  userPrompts: defineTable({
    userId: v.id("users"),
    prompt: v.string(),
    usageCount: v.number(), // How many times this prompt was used
    lastUsed: v.number(), // Timestamp of last use
    createdAt: v.number(), // When first used
  }).index("by_user", ["userId", "lastUsed"])
    .index("by_user_prompt", ["userId", "prompt"]),

  // Image merge requests and results
  imageMerges: defineTable({
    sessionId: v.id("paintingSessions"),
    userId: v.optional(v.string()), // User identity subject
    firstLayerId: v.string(), // ID of first layer to merge
    secondLayerId: v.string(), // ID of second layer to merge
    controlLayerId: v.optional(v.string()), // Optional control layer ID for controlnet
    mergeMode: v.union(v.literal("full"), v.literal("left_right"), v.literal("top_bottom")),
    status: aiOperationStatus,
    error: v.optional(v.string()),
    resultImageUrl: v.optional(v.string()),
    // Convex blob holding the (unplaced) merged output
    mergedImageStorageId: v.optional(v.id("_storage")),
    // Set once the output was placed on the canvas: ownership of the blob
    // moved to that aiGeneratedImages row and the output reference was cleared
    // (kept as history so the result can't be claimed again elsewhere).
    placedImageId: v.optional(v.id("aiGeneratedImages")),
    placedAt: v.optional(v.number()),
    // An output still unplaced at this time is deleted by the output sweep.
    outputExpiresAt: v.optional(v.number()),
    replicateId: v.optional(v.string()),
    createdAt: v.number(),
    completedAt: v.optional(v.number()),
  }).index("by_session", ["sessionId"])
    .index("by_merged_storage", ["mergedImageStorageId"])
    .index("by_status_created", ["status", "createdAt"])
    .index("by_user_status_created", ["userId", "status", "createdAt"])
    .index("by_output_expires", ["outputExpiresAt"]),

  // Background removal requests: the operation row that keys the token debit,
  // refunds, and stale-operation sweeps (same lifecycle as aiGenerations).
  backgroundRemovals: defineTable({
    sessionId: v.id("paintingSessions"),
    userId: v.optional(v.string()), // User identity subject
    targetLayerId: v.optional(v.string()),
    status: aiOperationStatus,
    error: v.optional(v.string()),
    resultImageUrl: v.optional(v.string()),
    // Convex blob holding the (unplaced) background-removed output
    resultStorageId: v.optional(v.id("_storage")),
    // Set once the output was placed on the canvas: ownership of the blob
    // moved to that aiGeneratedImages row and the output reference was cleared
    // (kept as history so the result can't be claimed again elsewhere).
    placedImageId: v.optional(v.id("aiGeneratedImages")),
    placedAt: v.optional(v.number()),
    // An output still unplaced at this time is deleted by the output sweep.
    outputExpiresAt: v.optional(v.number()),
    replicateId: v.optional(v.string()),
    createdAt: v.number(),
    completedAt: v.optional(v.number()),
  }).index("by_session", ["sessionId"])
    .index("by_result_storage", ["resultStorageId"])
    .index("by_status_created", ["status", "createdAt"])
    .index("by_user_status_created", ["userId", "status", "createdAt"])
    .index("by_output_expires", ["outputExpiresAt"]),
});

export default schema;
