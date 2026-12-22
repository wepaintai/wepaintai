import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

// Clean up stale live strokes every 5 minutes (real-time previews run over
// WebRTC P2P while Convex liveStrokes is disabled in the main editor, reducing
// daily cron churn 10x while still sweeping any legacy/fallback rows).
crons.interval(
  "cleanup stale live strokes",
  { minutes: 5 },
  internal.liveStrokes.cleanupStaleLiveStrokes,
  {}
);

/* Clean up old WebRTC signals every minute */
crons.interval(
  "cleanup old webrtc signals",
  { minutes: 1 },
  internal.webrtc.cleanupOldSignals,
  {}
);

// Clean up old presence records periodically to expire stale users
crons.interval(
  "cleanup old presence",
  { minutes: 5 },
  internal.presence.cleanupOldPresenceInternal,
  {}
);

// Hard-delete soft-deleted sessions after their restore grace window
crons.interval(
  "purge deleted sessions",
  { hours: 6 },
  internal.paintingSessions.purgeDeletedSessions,
  {}
);

// Settle Polar purchases stuck in pending (e.g. a lost webhook delivery)
crons.interval(
  "reconcile pending polar purchases",
  { minutes: 15 },
  internal.polarReconcile.reconcilePendingPurchases,
  {}
);

// Clean up expired single-use image upload intents and abandoned uploads
crons.interval(
  "cleanup expired upload intents",
  { minutes: 15 },
  internal.images.cleanupExpiredUploadIntents,
  {}
);

// Settle AI operations whose action died: refund rows that never reached the
// provider, mark provider-accepted rows failed_billed, free canvas snapshots
crons.interval(
  "cleanup stale ai operations",
  { minutes: 15 },
  internal.aiOperations.cleanupStaleOperations,
  {}
);

// Delete AI outputs that were never placed on the canvas within their TTL
crons.interval(
  "expire unplaced ai outputs",
  { hours: 1 },
  internal.storageLifecycle.expireUnplacedOutputs,
  {}
);

// Backstop: delete blobs older than 24h that nothing references
crons.interval(
  "sweep orphaned storage",
  { hours: 24 },
  internal.storageLifecycle.sweepOrphanedStorage,
  {}
);

export default crons;
