use laravel::model::update;
use laravel::prelude::*;
use laravel::storage;
use laravel::str::Uuid;
use laravel::stream::TryStreamExt;

use crate::models::{
    AiGeneratedImage, AiGeneration, BackgroundRemoval, DeletedStroke, ImageMerge,
    ImageUploadIntent, LiveStroke, PaintLayer, PaintingSession, Stroke, UploadedImage,
    UserPresence, ViewerState, WebrtcSignal,
};

pub const STORAGE_DISK: &str = "public";
pub const SOFT_DELETE_GRACE_DAYS: i64 = 30;
pub const UNPLACED_OUTPUT_TTL_HOURS: i64 = 24;

fn configured_disk() -> laravel::Result<storage::Disk> {
    let name = &laravel::config().filesystems.default;
    let disk_name = if name.trim().is_empty() {
        STORAGE_DISK
    } else {
        name.as_str()
    };
    storage::disk(disk_name)
}

pub async fn storage_url(path: &str) -> laravel::Result<String> {
    let disk = configured_disk()?;
    disk.url(path).await
}

pub async fn put_blob(path: &str, bytes: &[u8]) -> laravel::Result<String> {
    let disk = configured_disk()?;
    disk.put(path, bytes).await?;
    disk.url(path).await
}

pub async fn is_storage_referenced(path: &str) -> laravel::Result<bool> {
    if UploadedImage::query()
        .filter(UploadedImage::storage_path.eq(path))
        .exists()
        .await?
    {
        return Ok(true);
    }

    if ImageUploadIntent::query()
        .filter(
            ImageUploadIntent::storage_path.eq(path) & ImageUploadIntent::consumed_at.is_null(),
        )
        .exists()
        .await?
    {
        return Ok(true);
    }

    if AiGeneratedImage::query()
        .filter(AiGeneratedImage::storage_path.eq(path))
        .exists()
        .await?
    {
        return Ok(true);
    }

    if AiGeneration::query()
        .filter(
            AiGeneration::generated_image_path.eq(path)
                | AiGeneration::canvas_snapshot_path.eq(path),
        )
        .exists()
        .await?
    {
        return Ok(true);
    }

    if ImageMerge::query()
        .filter(ImageMerge::merged_image_path.eq(path))
        .exists()
        .await?
    {
        return Ok(true);
    }

    if BackgroundRemoval::query()
        .filter(BackgroundRemoval::result_storage_path.eq(path))
        .exists()
        .await?
    {
        return Ok(true);
    }

    Ok(false)
}

pub async fn delete_storage_if_unreferenced(path: &str) -> laravel::Result<bool> {
    if path.is_empty() || is_storage_referenced(path).await? {
        return Ok(false);
    }

    let disk = configured_disk()?;
    disk.delete(path).await?;
    Ok(true)
}

#[derive(Debug)]
pub enum AiOutputOwner {
    Generation(AiGeneration),
    Merge(ImageMerge),
    BackgroundRemoval(BackgroundRemoval),
    ExistingLayer(AiGeneratedImage),
}

/// Confirm that `storage_path` is a completed AI output belonging to `session_id`
/// (or an already-placed AI layer in this session). Rejects arbitrary uploaded
/// images, upload intents, canvas snapshots, or foreign-session blobs.
pub async fn resolve_ai_output_owner(
    session_id: Uuid,
    storage_path: &str,
) -> laravel::Result<Option<AiOutputOwner>> {
    if let Some(generation) = AiGeneration::first_where(
        AiGeneration::session_id.eq(session_id)
            & AiGeneration::generated_image_path.eq(storage_path)
            & AiGeneration::status.eq("completed"),
    )
    .await?
    {
        return Ok(Some(AiOutputOwner::Generation(generation)));
    }

    if let Some(merge) = ImageMerge::first_where(
        ImageMerge::session_id.eq(session_id)
            & ImageMerge::merged_image_path.eq(storage_path)
            & ImageMerge::status.eq("completed"),
    )
    .await?
    {
        return Ok(Some(AiOutputOwner::Merge(merge)));
    }

    if let Some(removal) = BackgroundRemoval::first_where(
        BackgroundRemoval::session_id.eq(session_id)
            & BackgroundRemoval::result_storage_path.eq(storage_path)
            & BackgroundRemoval::status.eq("completed"),
    )
    .await?
    {
        return Ok(Some(AiOutputOwner::BackgroundRemoval(removal)));
    }

    if let Some(layer) = AiGeneratedImage::first_where(
        AiGeneratedImage::session_id.eq(session_id)
            & AiGeneratedImage::storage_path.eq(storage_path),
    )
    .await?
    {
        return Ok(Some(AiOutputOwner::ExistingLayer(layer)));
    }

    Ok(None)
}

pub async fn transfer_ai_output_to_layer(
    owner: AiOutputOwner,
    placed_image_id: Uuid,
) -> laravel::Result<()> {
    let now = laravel::now();
    match owner {
        AiOutputOwner::Generation(mut row) => {
            update!(row {
                generated_image_path: None::<String>,
                placed_image_id: Some(placed_image_id),
                placed_at: Some(now),
                output_expires_at: None::<laravel::time::Timestamp>,
            })
            .await?;
        }
        AiOutputOwner::Merge(mut row) => {
            update!(row {
                merged_image_path: None::<String>,
                placed_image_id: Some(placed_image_id),
                placed_at: Some(now),
                output_expires_at: None::<laravel::time::Timestamp>,
            })
            .await?;
        }
        AiOutputOwner::BackgroundRemoval(mut row) => {
            update!(row {
                result_storage_path: None::<String>,
                placed_image_id: Some(placed_image_id),
                placed_at: Some(now),
                output_expires_at: None::<laravel::time::Timestamp>,
            })
            .await?;
        }
        AiOutputOwner::ExistingLayer(_) => {}
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Scheduled Maintenance Tasks (migrated from convex/crons.ts)
// ---------------------------------------------------------------------------

pub async fn cleanup_stale_live_strokes() -> laravel::Result<u64> {
    let cutoff = laravel::now() - 30.seconds();
    LiveStroke::query()
        .filter(LiveStroke::last_updated.lt(cutoff))
        .delete()
        .await
}

pub async fn cleanup_old_webrtc_signals() -> laravel::Result<u64> {
    let cutoff = laravel::now() - 60.seconds();
    WebrtcSignal::query()
        .filter(WebrtcSignal::timestamp.lt(cutoff))
        .delete()
        .await
}

pub async fn cleanup_old_presence() -> laravel::Result<u64> {
    let cutoff = laravel::now() - 1.hour();
    UserPresence::query()
        .filter(UserPresence::last_seen.lt(cutoff))
        .delete()
        .await
}

pub async fn cleanup_expired_upload_intents() -> laravel::Result<usize> {
    let now = laravel::now().timestamp();
    let expired = ImageUploadIntent::query()
        .filter(
            ImageUploadIntent::consumed_at.is_null()
                & ImageUploadIntent::abandoned_at.is_null()
                & ImageUploadIntent::expires_at.lt(now),
        )
        .limit(100)
        .get()
        .await?;

    let mut abandoned = 0;
    for mut intent in expired {
        let storage_path = intent.storage_path.clone();
        update!(intent {
            storage_path: None::<String>,
            abandoned_at: Some(now),
        })
        .await?;
        if let Some(path) = storage_path {
            let _ = delete_storage_if_unreferenced(&path).await;
        }
        abandoned += 1;
    }

    let purge_cutoff = (laravel::now() - 1.hour()).timestamp();
    ImageUploadIntent::query()
        .filter(
            ImageUploadIntent::expires_at.lt(purge_cutoff)
                & (ImageUploadIntent::consumed_at.is_not_null()
                    | ImageUploadIntent::abandoned_at.is_not_null()),
        )
        .delete()
        .await?;

    Ok(abandoned)
}

pub async fn expire_unplaced_outputs() -> laravel::Result<usize> {
    let now = laravel::now().timestamp();
    let mut expired_count = 0;

    let generations = AiGeneration::query()
        .filter(
            AiGeneration::output_expires_at.is_not_null()
                & AiGeneration::output_expires_at.lt(now)
                & AiGeneration::generated_image_path.is_not_null(),
        )
        .limit(100)
        .get()
        .await?;
    for mut row in generations {
        let path = row.generated_image_path.clone();
        update!(row {
            generated_image_path: None::<String>,
            result_image_url: None::<String>,
            output_expires_at: None::<laravel::time::Timestamp>,
        })
        .await?;
        if let Some(path) = path {
            let _ = delete_storage_if_unreferenced(&path).await;
        }
        expired_count += 1;
    }

    let merges = ImageMerge::query()
        .filter(
            ImageMerge::output_expires_at.is_not_null()
                & ImageMerge::output_expires_at.lt(now)
                & ImageMerge::merged_image_path.is_not_null(),
        )
        .limit(100)
        .get()
        .await?;
    for mut row in merges {
        let path = row.merged_image_path.clone();
        update!(row {
            merged_image_path: None::<String>,
            result_image_url: None::<String>,
            output_expires_at: None::<laravel::time::Timestamp>,
        })
        .await?;
        if let Some(path) = path {
            let _ = delete_storage_if_unreferenced(&path).await;
        }
        expired_count += 1;
    }

    let removals = BackgroundRemoval::query()
        .filter(
            BackgroundRemoval::output_expires_at.is_not_null()
                & BackgroundRemoval::output_expires_at.lt(now)
                & BackgroundRemoval::result_storage_path.is_not_null(),
        )
        .limit(100)
        .get()
        .await?;
    for mut row in removals {
        let path = row.result_storage_path.clone();
        update!(row {
            result_storage_path: None::<String>,
            result_image_url: None::<String>,
            output_expires_at: None::<laravel::time::Timestamp>,
        })
        .await?;
        if let Some(path) = path {
            let _ = delete_storage_if_unreferenced(&path).await;
        }
        expired_count += 1;
    }

    Ok(expired_count)
}

/// Hard-delete soft-deleted sessions past the 30-day restore grace window along
/// with all child rows and unreferenced storage blobs. Never touches `token_transactions`.
pub async fn purge_deleted_sessions() -> laravel::Result<usize> {
    let now = laravel::now().timestamp();
    let grace_cutoff = (laravel::now() - SOFT_DELETE_GRACE_DAYS.days()).timestamp();

    let due_sessions = PaintingSession::query()
        .filter(
            PaintingSession::deleted_at.is_not_null() & PaintingSession::deleted_at.lt(grace_cutoff),
        )
        .limit(20)
        .get()
        .await?;

    let mut purged = 0;
    for mut session in due_sessions {
        let session_id = session.id;
        if session.purge_started_at.is_none() {
            update!(session {
                purge_started_at: Some(now),
            })
            .await?;
        }

        let mut candidate_paths: Vec<String> = Vec::new();

        for row in UploadedImage::query()
            .filter(UploadedImage::session_id.eq(session_id))
            .get()
            .await?
        {
            candidate_paths.push(row.storage_path.clone());
            row.delete().await?;
        }

        for row in ImageUploadIntent::query()
            .filter(ImageUploadIntent::session_id.eq(session_id))
            .get()
            .await?
        {
            if let Some(path) = &row.storage_path {
                candidate_paths.push(path.clone());
            }
            row.delete().await?;
        }

        for row in AiGeneratedImage::query()
            .filter(AiGeneratedImage::session_id.eq(session_id))
            .get()
            .await?
        {
            if let Some(path) = &row.storage_path {
                candidate_paths.push(path.clone());
            }
            row.delete().await?;
        }

        for row in AiGeneration::query()
            .filter(AiGeneration::session_id.eq(session_id))
            .get()
            .await?
        {
            if let Some(path) = &row.generated_image_path {
                candidate_paths.push(path.clone());
            }
            if let Some(path) = &row.canvas_snapshot_path {
                candidate_paths.push(path.clone());
            }
            row.delete().await?;
        }

        for row in ImageMerge::query()
            .filter(ImageMerge::session_id.eq(session_id))
            .get()
            .await?
        {
            if let Some(path) = &row.merged_image_path {
                candidate_paths.push(path.clone());
            }
            row.delete().await?;
        }

        for row in BackgroundRemoval::query()
            .filter(BackgroundRemoval::session_id.eq(session_id))
            .get()
            .await?
        {
            if let Some(path) = &row.result_storage_path {
                candidate_paths.push(path.clone());
            }
            row.delete().await?;
        }

        Stroke::query()
            .filter(Stroke::session_id.eq(session_id))
            .delete()
            .await?;
        DeletedStroke::query()
            .filter(DeletedStroke::session_id.eq(session_id))
            .delete()
            .await?;
        PaintLayer::query()
            .filter(PaintLayer::session_id.eq(session_id))
            .delete()
            .await?;
        UserPresence::query()
            .filter(UserPresence::session_id.eq(session_id))
            .delete()
            .await?;
        LiveStroke::query()
            .filter(LiveStroke::session_id.eq(session_id))
            .delete()
            .await?;
        WebrtcSignal::query()
            .filter(WebrtcSignal::session_id.eq(session_id))
            .delete()
            .await?;
        ViewerState::query()
            .filter(ViewerState::session_id.eq(session_id))
            .delete()
            .await?;

        session.delete().await?;

        for path in candidate_paths {
            let _ = delete_storage_if_unreferenced(&path).await;
        }

        purged += 1;
    }

    Ok(purged)
}

pub async fn sweep_orphaned_storage() -> laravel::Result<usize> {
    let disk = configured_disk()?;
    let cutoff = (laravel::now() - 24.hours()).timestamp();
    let mut deleted = 0;

    for folder in ["uploads", "ai-outputs", "canvas-snapshots"] {
        let stream = disk.all_files(folder);
        let files: Vec<String> = stream.try_collect().await.unwrap_or_default();
        for path in files {
            let Ok(meta) = disk.metadata(&path).await else {
                continue;
            };
            let is_old = meta
                .last_modified
                .and_then(|st| laravel::time::Timestamp::try_from(st).ok())
                .is_some_and(|ts| ts < cutoff);
            if is_old && !is_storage_referenced(&path).await? {
                let _ = disk.delete(&path).await;
                deleted += 1;
            }
        }
    }

    Ok(deleted)
}
