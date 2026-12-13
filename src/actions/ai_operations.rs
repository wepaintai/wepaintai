use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde_json::json;

use crate::actions::session_access::get_session_access;
use crate::actions::storage_lifecycle::{UNPLACED_OUTPUT_TTL_HOURS, delete_storage_if_unreferenced};
use crate::actions::tokens::{
    DebitOutcome, MAX_PROMPT_LENGTH, TokenOperationType, debit_user_for_operation,
    refund_user_for_operation,
};
use crate::models::{AiGeneration, BackgroundRemoval, ImageMerge, PaintingSession, User};

pub enum BeginOperationSpec {
    AiGeneration {
        prompt: String,
        provider: &'static str,
    },
    ImageMerge {
        first_layer_id: String,
        second_layer_id: String,
        control_layer_id: Option<String>,
        merge_mode: String,
    },
    BackgroundRemoval {
        target_layer_id: Option<String>,
    },
}

pub enum BeginOperationOutcome {
    Started { operation_id: Uuid },
    NotFound,
    Unauthorized,
    InsufficientTokens,
    PromptTooLong,
}

pub fn begin_error_message(outcome: &BeginOperationOutcome) -> &'static str {
    match outcome {
        BeginOperationOutcome::NotFound => "Session not found",
        BeginOperationOutcome::Unauthorized => "You don't have permission to edit this painting",
        BeginOperationOutcome::InsufficientTokens => {
            "Insufficient tokens. Please purchase more tokens to continue."
        }
        BeginOperationOutcome::PromptTooLong => "Prompt is too long (max 2000 characters).",
        BeginOperationOutcome::Started { .. } => "",
    }
}

pub async fn begin_operation(
    session_id: Uuid,
    user: &User,
    guest_key: Option<&str>,
    edit_key: Option<&str>,
    spec: BeginOperationSpec,
) -> laravel::Result<BeginOperationOutcome> {
    let Some(session) = PaintingSession::find(session_id).await? else {
        return Ok(BeginOperationOutcome::NotFound);
    };
    if session.deleted_at.is_some() {
        return Ok(BeginOperationOutcome::NotFound);
    }

    let access = get_session_access(&session, Some(user), guest_key, edit_key);
    if !access.can_edit {
        return Ok(BeginOperationOutcome::Unauthorized);
    }

    if let BeginOperationSpec::AiGeneration { prompt, .. } = &spec
        && prompt.chars().count() > MAX_PROMPT_LENGTH
    {
        return Ok(BeginOperationOutcome::PromptTooLong);
    }

    let (op_type, operation_id, metadata) = match &spec {
        BeginOperationSpec::AiGeneration { .. } => {
            let id = laravel::str::uuid7();
            (
                TokenOperationType::AiGeneration,
                id,
                json!({ "aiGenerationId": id.to_string(), "sessionId": session_id.to_string() }),
            )
        }
        BeginOperationSpec::ImageMerge { .. } => {
            let id = laravel::str::uuid7();
            (
                TokenOperationType::ImageMerge,
                id,
                json!({ "imageMergeId": id.to_string(), "sessionId": session_id.to_string() }),
            )
        }
        BeginOperationSpec::BackgroundRemoval { target_layer_id } => {
            let id = laravel::str::uuid7();
            (
                TokenOperationType::BackgroundRemoval,
                id,
                json!({
                    "backgroundRemovalId": id.to_string(),
                    "sessionId": session_id.to_string(),
                    "targetLayerId": target_layer_id,
                }),
            )
        }
    };

    let debit = debit_user_for_operation(user.id, op_type, &operation_id.to_string(), Some(metadata))
        .await?;
    if debit == DebitOutcome::InsufficientTokens {
        return Ok(BeginOperationOutcome::InsufficientTokens);
    }

    let insert_result = match spec {
        BeginOperationSpec::AiGeneration { prompt, provider } => create!(AiGeneration {
            id: operation_id,
            session_id,
            user_id: user.id,
            prompt: Some(prompt),
            status: "pending",
            provider: Some(provider.to_owned()),
        })
        .await
        .map(|_| ()),
        BeginOperationSpec::ImageMerge {
            first_layer_id,
            second_layer_id,
            control_layer_id,
            merge_mode,
        } => create!(ImageMerge {
            id: operation_id,
            session_id,
            user_id: user.id,
            first_layer_id,
            second_layer_id,
            control_layer_id,
            merge_mode,
            status: "pending",
        })
        .await
        .map(|_| ()),
        BeginOperationSpec::BackgroundRemoval { target_layer_id } => create!(BackgroundRemoval {
            id: operation_id,
            session_id,
            user_id: user.id,
            target_layer_id,
            status: "pending",
        })
        .await
        .map(|_| ()),
    };

    if let Err(error) = insert_result {
        let _ = refund_user_for_operation(
            user.id,
            op_type,
            &operation_id.to_string(),
            Some("Operation record creation failed"),
        )
        .await;
        return Err(error);
    }

    Ok(BeginOperationOutcome::Started { operation_id })
}

pub async fn record_canvas_snapshot(
    operation_id: Uuid,
    snapshot_path: String,
) -> laravel::Result<bool> {
    let Some(mut row) = AiGeneration::find(operation_id).await? else {
        return Ok(false);
    };
    if row.status != "pending" {
        return Ok(false);
    }
    update!(row {
        canvas_snapshot_path: Some(snapshot_path),
    })
    .await?;
    Ok(true)
}

pub async fn mark_processing(
    op_type: TokenOperationType,
    operation_id: Uuid,
    replicate_id: Option<String>,
) -> laravel::Result<()> {
    let now = laravel::now().timestamp();
    match op_type {
        TokenOperationType::AiGeneration => {
            if let Some(mut row) = AiGeneration::find(operation_id).await?
                && row.status == "pending"
            {
                update!(row {
                    status: "processing",
                    replicate_id,
                    processing_started_at: Some(now),
                })
                .await?;
            }
        }
        TokenOperationType::ImageMerge => {
            if let Some(mut row) = ImageMerge::find(operation_id).await?
                && row.status == "pending"
            {
                update!(row {
                    status: "processing",
                    replicate_id,
                })
                .await?;
            }
        }
        TokenOperationType::BackgroundRemoval => {
            if let Some(mut row) = BackgroundRemoval::find(operation_id).await?
                && row.status == "pending"
            {
                update!(row {
                    status: "processing",
                    replicate_id,
                })
                .await?;
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompleteOutcome {
    Completed,
    AccessLost,
    AlreadyFinalized,
}

pub async fn complete_operation(
    op_type: TokenOperationType,
    operation_id: Uuid,
    user: &User,
    guest_key: Option<&str>,
    edit_key: Option<&str>,
    result_image_url: String,
    result_storage_path: String,
) -> laravel::Result<CompleteOutcome> {
    let now = laravel::now().timestamp();
    let expires_at = now + UNPLACED_OUTPUT_TTL_HOURS.hours();

    let (session_id, row_user_id, status, snapshot_path) = match op_type {
        TokenOperationType::AiGeneration => {
            let Some(row) = AiGeneration::find(operation_id).await? else {
                let _ = delete_storage_if_unreferenced(&result_storage_path).await;
                return Ok(CompleteOutcome::AlreadyFinalized);
            };
            (
                row.session_id,
                row.user_id,
                row.status,
                row.canvas_snapshot_path,
            )
        }
        TokenOperationType::ImageMerge => {
            let Some(row) = ImageMerge::find(operation_id).await? else {
                let _ = delete_storage_if_unreferenced(&result_storage_path).await;
                return Ok(CompleteOutcome::AlreadyFinalized);
            };
            (row.session_id, row.user_id, row.status, None)
        }
        TokenOperationType::BackgroundRemoval => {
            let Some(row) = BackgroundRemoval::find(operation_id).await? else {
                let _ = delete_storage_if_unreferenced(&result_storage_path).await;
                return Ok(CompleteOutcome::AlreadyFinalized);
            };
            (row.session_id, row.user_id, row.status, None)
        }
    };

    if status != "pending" && status != "processing" {
        let _ = delete_storage_if_unreferenced(&result_storage_path).await;
        return Ok(CompleteOutcome::AlreadyFinalized);
    }

    let still_authorized = if row_user_id != user.id {
        false
    } else if let Some(session) = PaintingSession::find(session_id).await? {
        get_session_access(&session, Some(user), guest_key, edit_key).can_edit
    } else {
        false
    };

    if !still_authorized {
        fail_operation(
            op_type,
            operation_id,
            false,
            "Access to this session was revoked before completion",
        )
        .await?;
        let _ = delete_storage_if_unreferenced(&result_storage_path).await;
        return Ok(CompleteOutcome::AccessLost);
    }

    match op_type {
        TokenOperationType::AiGeneration => {
            let mut row = AiGeneration::find_or_fail(operation_id).await?;
            let duration_ms = row
                .processing_started_at
                .map(|start| (now.as_millisecond() - start.as_millisecond()).max(0));
            update!(row {
                status: "completed",
                result_image_url: Some(result_image_url),
                generated_image_path: Some(result_storage_path),
                canvas_snapshot_path: None::<String>,
                output_expires_at: Some(expires_at),
                completed_at: Some(now),
                processing_duration_ms: duration_ms,
            })
            .await?;
        }
        TokenOperationType::ImageMerge => {
            let mut row = ImageMerge::find_or_fail(operation_id).await?;
            update!(row {
                status: "completed",
                result_image_url: Some(result_image_url),
                merged_image_path: Some(result_storage_path),
                output_expires_at: Some(expires_at),
                completed_at: Some(now),
            })
            .await?;
        }
        TokenOperationType::BackgroundRemoval => {
            let mut row = BackgroundRemoval::find_or_fail(operation_id).await?;
            update!(row {
                status: "completed",
                result_image_url: Some(result_image_url),
                result_storage_path: Some(result_storage_path),
                output_expires_at: Some(expires_at),
                completed_at: Some(now),
            })
            .await?;
        }
    }

    if let Some(snapshot) = snapshot_path {
        let _ = delete_storage_if_unreferenced(&snapshot).await;
    }

    Ok(CompleteOutcome::Completed)
}

/// Settle a pending/processing AI operation as `failed` (with refund) or
/// `failed_billed` (provider already accepted, no refund).
pub async fn fail_operation(
    op_type: TokenOperationType,
    operation_id: Uuid,
    refund: bool,
    error: &str,
) -> laravel::Result<bool> {
    let target_status = if refund { "failed" } else { "failed_billed" };
    let now = laravel::now().timestamp();
    let mut snapshot_to_delete: Option<String> = None;

    let user_id = match op_type {
        TokenOperationType::AiGeneration => {
            let Some(mut row) = AiGeneration::find(operation_id).await? else {
                return Ok(false);
            };
            if row.status != "pending" && row.status != "processing" {
                return Ok(false);
            }
            snapshot_to_delete = row.canvas_snapshot_path.clone();
            let uid = row.user_id;
            update!(row {
                status: target_status,
                error: Some(error.to_owned()),
                canvas_snapshot_path: None::<String>,
                completed_at: Some(now),
            })
            .await?;
            uid
        }
        TokenOperationType::ImageMerge => {
            let Some(mut row) = ImageMerge::find(operation_id).await? else {
                return Ok(false);
            };
            if row.status != "pending" && row.status != "processing" {
                return Ok(false);
            }
            let uid = row.user_id;
            update!(row {
                status: target_status,
                error: Some(error.to_owned()),
                completed_at: Some(now),
            })
            .await?;
            uid
        }
        TokenOperationType::BackgroundRemoval => {
            let Some(mut row) = BackgroundRemoval::find(operation_id).await? else {
                return Ok(false);
            };
            if row.status != "pending" && row.status != "processing" {
                return Ok(false);
            }
            let uid = row.user_id;
            update!(row {
                status: target_status,
                error: Some(error.to_owned()),
                completed_at: Some(now),
            })
            .await?;
            uid
        }
    };

    if refund {
        let _ = refund_user_for_operation(user_id, op_type, &operation_id.to_string(), Some(error))
            .await;
    }

    if let Some(snapshot) = snapshot_to_delete {
        let _ = delete_storage_if_unreferenced(&snapshot).await;
    }

    Ok(true)
}

/// Settle stuck AI operations older than 30 minutes: `pending` rows are
/// refunded (`failed`), while `processing` rows are marked `failed_billed`.
pub async fn cleanup_stale_operations() -> laravel::Result<usize> {
    let cutoff = (laravel::now() - 30.minutes()).timestamp();
    let mut settled = 0;

    for row in AiGeneration::query()
        .filter(
            (AiGeneration::status.eq("pending") | AiGeneration::status.eq("processing"))
                & AiGeneration::created_at.lt(cutoff),
        )
        .limit(100)
        .get()
        .await?
    {
        let refund = row.status == "pending";
        if fail_operation(
            TokenOperationType::AiGeneration,
            row.id,
            refund,
            "Operation timed out",
        )
        .await?
        {
            settled += 1;
        }
    }

    for row in ImageMerge::query()
        .filter(
            (ImageMerge::status.eq("pending") | ImageMerge::status.eq("processing"))
                & ImageMerge::created_at.lt(cutoff),
        )
        .limit(100)
        .get()
        .await?
    {
        let refund = row.status == "pending";
        if fail_operation(
            TokenOperationType::ImageMerge,
            row.id,
            refund,
            "Operation timed out",
        )
        .await?
        {
            settled += 1;
        }
    }

    for row in BackgroundRemoval::query()
        .filter(
            (BackgroundRemoval::status.eq("pending") | BackgroundRemoval::status.eq("processing"))
                & BackgroundRemoval::created_at.lt(cutoff),
        )
        .limit(100)
        .get()
        .await?
    {
        let refund = row.status == "pending";
        if fail_operation(
            TokenOperationType::BackgroundRemoval,
            row.id,
            refund,
            "Operation timed out",
        )
        .await?
        {
            settled += 1;
        }
    }

    Ok(settled)
}
