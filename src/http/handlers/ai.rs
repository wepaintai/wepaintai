use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use laravel::auth::Auth;
use laravel::config::Section;
use laravel::http::client;
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::ai_operations::{
    BeginOperationOutcome, BeginOperationSpec, CompleteOutcome, begin_error_message,
    begin_operation, complete_operation, fail_operation, mark_processing, record_canvas_snapshot,
};
use crate::actions::session_access::get_session_access;
use crate::actions::storage_lifecycle::{put_blob, storage_url};
use crate::actions::tokens::{MAX_PROMPT_LENGTH, TokenOperationType};
use crate::config::services::AiServices;
use crate::events::broadcast_session_update;
use crate::http::handlers::{extract_keys_from_request, parse_json};
use crate::models::{
    AiGeneratedImage, AiGeneration, AiGenerationFeedItemDto, ImageMerge, PaintingSession,
    UploadedImage, User, UserPrompt,
};
use crate::services::gemini::{self, GeminiResult};
use crate::services::replicate::{
    BILLED_FAILURE_NOTE, CreatePredictionResult, PollPredictionResult, REFUNDED_FAILURE_NOTE,
    cancel_prediction, create_prediction, extract_output_url, is_moderation_error, poll_prediction,
};

const BG_REMOVAL_MODEL_VERSION: &str =
    "a029dff38972b5fda4ec5d75d7d1cd25aeff621d2cf4946a41055d7db66b80bc";
const IMAGE_MERGER_MODEL_VERSION: &str =
    "db2c826b6a7215fd31695acb73b5b2c91a077f88a2a264c003745e62901e2867";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateImageBody {
    pub prompt: String,
    pub image_data: String,
    pub weight: Option<f64>,
    pub canvas_width: Option<f64>,
    pub canvas_height: Option<f64>,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeImagesBody {
    pub first_layer_id: String,
    pub second_layer_id: String,
    pub control_layer_id: Option<String>,
    pub merge_mode: String,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveBackgroundBody {
    pub image_data: String,
    pub target_layer_id: Option<String>,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddUserPromptBody {
    pub prompt: String,
}

#[laravel::query]
pub struct LimitQuery {
    pub limit: Option<u64>,
}

fn decode_base64_image(image_data: &str) -> Result<Vec<u8>, ()> {
    let raw = image_data
        .split_once(',')
        .map_or(image_data, |(_, data)| data);
    STANDARD.decode(raw).map_err(|_| ())
}

fn aspect_ratio_for(width: Option<f64>, height: Option<f64>) -> &'static str {
    if let (Some(w), Some(h)) = (width, height)
        && w > 0.0
        && h > 0.0
    {
        let ratio = w / h;
        if ratio < 0.6 {
            return "9:16";
        } else if ratio < 0.8 {
            return "2:3";
        } else if ratio < 1.2 {
            return "1:1";
        } else if ratio < 1.5 {
            return "3:2";
        }
        return "16:9";
    }
    "1:1"
}

pub async fn generate_replicate(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    ai_config: Section<AiServices>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: GenerateImageBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    let prompt = body.prompt.trim().to_owned();
    if prompt.is_empty() {
        return Ok(Json(json!({ "success": false, "error": "Please enter a prompt." })));
    }
    if body.image_data.len() < 100 {
        return Ok(Json(json!({ "success": false, "error": "Canvas data is empty" })));
    }
    if prompt.chars().count() > MAX_PROMPT_LENGTH {
        return Ok(Json(json!({
            "success": false,
            "error": format!("Prompt is too long (max {MAX_PROMPT_LENGTH} characters).")
        })));
    }
    let weight = body
        .weight
        .filter(|w| w.is_finite())
        .unwrap_or(0.85)
        .clamp(0.0, 1.0);

    let Some(user) = auth.user().await? else {
        return Ok(Json(json!({
            "success": false,
            "error": "Please sign in to use AI generation."
        })));
    };

    let Some(replicate_token) = ai_config
        .replicate_api_token
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    else {
        return Ok(Json(json!({
            "success": false,
            "error": "AI generation not configured"
        })));
    };

    let begin = begin_operation(
        session_id,
        &user,
        guest_key.as_deref(),
        edit_key.as_deref(),
        BeginOperationSpec::AiGeneration {
            prompt: prompt.clone(),
            provider: "replicate",
        },
    )
    .await?;

    let operation_id = match begin {
        BeginOperationOutcome::Started { operation_id } => operation_id,
        other => {
            return Ok(Json(json!({
                "success": false,
                "error": begin_error_message(&other)
            })));
        }
    };

    let Ok(snapshot_bytes) = decode_base64_image(&body.image_data) else {
        fail_operation(
            TokenOperationType::AiGeneration,
            operation_id,
            true,
            "Invalid canvas image data.",
        )
        .await?;
        return Ok(Json(json!({
            "success": false,
            "error": format!("Failed to store canvas image. {REFUNDED_FAILURE_NOTE}")
        })));
    };

    let snapshot_path = format!("canvas-snapshots/{session_id}/{operation_id}.png");
    let snapshot_url = match put_blob(&snapshot_path, &snapshot_bytes).await {
        Ok(url) => url,
        Err(_) => {
            fail_operation(
                TokenOperationType::AiGeneration,
                operation_id,
                true,
                "Failed to store canvas image.",
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("Failed to store canvas image. {REFUNDED_FAILURE_NOTE}")
            })));
        }
    };

    if !record_canvas_snapshot(operation_id, snapshot_path).await? {
        return Ok(Json(json!({
            "success": false,
            "error": "This generation was already finalized."
        })));
    }

    let created = create_prediction(
        replicate_token,
        &ai_config.replicate_model_version,
        json!({
            "prompt": prompt,
            "input_image": snapshot_url,
            "aspect_ratio": aspect_ratio_for(body.canvas_width, body.canvas_height),
            "output_format": "png",
            "safety_tolerance": 2,
            "weight": weight * 2.0,
        }),
    )
    .await;

    let prediction_id = match created {
        CreatePredictionResult::Created { id } => id,
        CreatePredictionResult::Rejected { .. } => {
            fail_operation(
                TokenOperationType::AiGeneration,
                operation_id,
                true,
                "Failed to start AI generation.",
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("Failed to start AI generation. {REFUNDED_FAILURE_NOTE}")
            })));
        }
    };

    mark_processing(
        TokenOperationType::AiGeneration,
        operation_id,
        Some(prediction_id.clone()),
    )
    .await?;

    let poll = poll_prediction(
        replicate_token,
        &prediction_id,
        ai_config.replicate_timeout_seconds,
        ai_config.replicate_poll_interval_ms,
    )
    .await;

    let output = match poll {
        PollPredictionResult::Succeeded { output } => output,
        PollPredictionResult::Timeout | PollPredictionResult::PollError { .. } => {
            cancel_prediction(replicate_token, &prediction_id).await;
            fail_operation(
                TokenOperationType::AiGeneration,
                operation_id,
                false,
                "Generation timed out and was canceled.",
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("Generation timed out and was canceled. {BILLED_FAILURE_NOTE}")
            })));
        }
        PollPredictionResult::Failed { error } => {
            let msg = if is_moderation_error(&error) {
                "Content moderation flagged this request. Please try a different prompt.".to_owned()
            } else {
                format!("Generation failed: {error}.")
            };
            fail_operation(TokenOperationType::AiGeneration, operation_id, false, &msg).await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("{msg} {BILLED_FAILURE_NOTE}")
            })));
        }
    };

    let Some(output_url) = extract_output_url(&output) else {
        fail_operation(
            TokenOperationType::AiGeneration,
            operation_id,
            false,
            "Replicate returned an invalid result.",
        )
        .await?;
        return Ok(Json(json!({
            "success": false,
            "error": format!("Replicate returned an invalid result. {BILLED_FAILURE_NOTE}")
        })));
    };

    let downloaded = match client::get(&output_url).timeout(60.seconds()).await {
        Ok(resp) if resp.successful() => resp.bytes().to_vec(),
        _ => {
            fail_operation(
                TokenOperationType::AiGeneration,
                operation_id,
                false,
                "Failed to download generated image.",
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("Failed to download generated image. {BILLED_FAILURE_NOTE}")
            })));
        }
    };

    let output_path = format!("ai-outputs/{session_id}/{operation_id}.png");
    let final_url = match put_blob(&output_path, &downloaded).await {
        Ok(url) => url,
        Err(_) => {
            fail_operation(
                TokenOperationType::AiGeneration,
                operation_id,
                false,
                "Failed to store generated image.",
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("Failed to store generated image. {BILLED_FAILURE_NOTE}")
            })));
        }
    };

    let completion = complete_operation(
        TokenOperationType::AiGeneration,
        operation_id,
        &user,
        guest_key.as_deref(),
        edit_key.as_deref(),
        final_url.clone(),
        output_path.clone(),
    )
    .await?;

    if completion != CompleteOutcome::Completed {
        let error = if completion == CompleteOutcome::AccessLost {
            "You no longer have access to this painting, so the result was discarded."
        } else {
            "This generation was already finalized."
        };
        return Ok(Json(json!({ "success": false, "error": error })));
    }

    broadcast_session_update(session_id, "ai", json!({ "operationId": operation_id.to_string() }))
        .await;

    Ok(Json(json!({
        "success": true,
        "imageUrl": final_url,
        "storageId": output_path,
    })))
}

pub async fn generate_gemini(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    ai_config: Section<AiServices>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: GenerateImageBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    let prompt = body.prompt.trim().to_owned();
    if prompt.is_empty() {
        return Ok(Json(json!({ "success": false, "error": "Please enter a prompt." })));
    }
    if body.image_data.len() < 100 {
        return Ok(Json(json!({ "success": false, "error": "Canvas data is empty" })));
    }
    if prompt.chars().count() > MAX_PROMPT_LENGTH {
        return Ok(Json(json!({
            "success": false,
            "error": format!("Prompt is too long (max {MAX_PROMPT_LENGTH} characters).")
        })));
    }

    let Some(user) = auth.user().await? else {
        return Ok(Json(json!({
            "success": false,
            "error": "Please sign in to use AI generation."
        })));
    };

    let Some(api_key) = ai_config
        .gemini_api_key
        .as_deref()
        .map(str::trim)
        .filter(|k| !k.is_empty())
    else {
        return Ok(Json(json!({
            "success": false,
            "error": "AI generation not configured"
        })));
    };

    let begin = begin_operation(
        session_id,
        &user,
        guest_key.as_deref(),
        edit_key.as_deref(),
        BeginOperationSpec::AiGeneration {
            prompt: prompt.clone(),
            provider: "gemini",
        },
    )
    .await?;

    let operation_id = match begin {
        BeginOperationOutcome::Started { operation_id } => operation_id,
        other => {
            return Ok(Json(json!({
                "success": false,
                "error": begin_error_message(&other)
            })));
        }
    };

    mark_processing(TokenOperationType::AiGeneration, operation_id, None).await?;

    let image_bytes = match gemini::generate_image(api_key, &prompt, &body.image_data).await {
        GeminiResult::ImageBytes(bytes) => bytes,
        GeminiResult::Rejected(msg) => {
            fail_operation(TokenOperationType::AiGeneration, operation_id, true, &msg).await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("{msg} {REFUNDED_FAILURE_NOTE}")
            })));
        }
        GeminiResult::BilledFailure(msg) => {
            fail_operation(TokenOperationType::AiGeneration, operation_id, false, &msg).await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("{msg} {BILLED_FAILURE_NOTE}")
            })));
        }
    };

    let output_path = format!("ai-outputs/{session_id}/{operation_id}.png");
    let final_url = match put_blob(&output_path, &image_bytes).await {
        Ok(url) => url,
        Err(_) => {
            fail_operation(
                TokenOperationType::AiGeneration,
                operation_id,
                false,
                "Failed to store generated image.",
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("Failed to store generated image. {BILLED_FAILURE_NOTE}")
            })));
        }
    };

    let completion = complete_operation(
        TokenOperationType::AiGeneration,
        operation_id,
        &user,
        guest_key.as_deref(),
        edit_key.as_deref(),
        final_url.clone(),
        output_path.clone(),
    )
    .await?;

    if completion != CompleteOutcome::Completed {
        let error = if completion == CompleteOutcome::AccessLost {
            "You no longer have access to this painting, so the result was discarded."
        } else {
            "This generation was already finalized."
        };
        return Ok(Json(json!({ "success": false, "error": error })));
    }

    broadcast_session_update(session_id, "ai", json!({ "operationId": operation_id.to_string() }))
        .await;

    Ok(Json(json!({
        "success": true,
        "imageUrl": final_url,
        "storageId": output_path,
    })))
}

async fn resolve_layer_url(session_id: Uuid, raw_layer_id: &str) -> laravel::Result<Option<String>> {
    let Ok(layer_id) = raw_layer_id.parse::<Uuid>() else {
        return Ok(None);
    };

    if let Some(ai_img) = AiGeneratedImage::find(layer_id).await?
        && ai_img.session_id == session_id
    {
        if let Some(path) = ai_img.storage_path.as_deref()
            && let Ok(url) = storage_url(path).await
        {
            return Ok(Some(url));
        }
        return Ok(Some(ai_img.image_url));
    }

    if let Some(uploaded) = UploadedImage::find(layer_id).await?
        && uploaded.session_id == session_id
    {
        return Ok(storage_url(&uploaded.storage_path).await.ok());
    }

    Ok(None)
}

pub async fn merge_images(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    ai_config: Section<AiServices>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: MergeImagesBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    if !matches!(body.merge_mode.as_str(), "full" | "left_right" | "top_bottom") {
        return Ok(Json(json!({ "success": false, "error": "Invalid merge mode" })));
    }
    if body.first_layer_id == body.second_layer_id {
        return Ok(Json(json!({
            "success": false,
            "error": "Please select two different layers to merge."
        })));
    }

    let Some(user) = auth.user().await? else {
        return Ok(Json(json!({
            "success": false,
            "error": "Please sign in to use image merging."
        })));
    };

    let Some(replicate_token) = ai_config
        .replicate_api_token
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    else {
        return Ok(Json(json!({
            "success": false,
            "error": "Image merging not configured"
        })));
    };

    let Some(first_url) = resolve_layer_url(session_id, &body.first_layer_id).await? else {
        return Ok(Json(json!({
            "success": false,
            "error": "First layer image not found in this session."
        })));
    };
    let Some(second_url) = resolve_layer_url(session_id, &body.second_layer_id).await? else {
        return Ok(Json(json!({
            "success": false,
            "error": "Second layer image not found in this session."
        })));
    };
    let control_url = match body.control_layer_id.as_deref() {
        Some(id) if !id.is_empty() => match resolve_layer_url(session_id, id).await? {
            Some(url) => Some(url),
            None => {
                return Ok(Json(json!({
                    "success": false,
                    "error": "Control layer not found in this session."
                })));
            }
        },
        _ => None,
    };

    let begin = begin_operation(
        session_id,
        &user,
        guest_key.as_deref(),
        edit_key.as_deref(),
        BeginOperationSpec::ImageMerge {
            first_layer_id: body.first_layer_id.clone(),
            second_layer_id: body.second_layer_id.clone(),
            control_layer_id: body.control_layer_id.clone(),
            merge_mode: body.merge_mode.clone(),
        },
    )
    .await?;

    let operation_id = match begin {
        BeginOperationOutcome::Started { operation_id } => operation_id,
        other => {
            return Ok(Json(json!({
                "success": false,
                "error": begin_error_message(&other)
            })));
        }
    };

    let mut input = json!({
        "image_1": first_url,
        "image_2": second_url,
        "merge_option": body.merge_mode,
        "output_format": "png",
    });
    if let Some(ctrl) = control_url {
        input["control_image"] = json!(ctrl);
    }

    let created = create_prediction(replicate_token, IMAGE_MERGER_MODEL_VERSION, input).await;
    let prediction_id = match created {
        CreatePredictionResult::Created { id } => id,
        CreatePredictionResult::Rejected { .. } => {
            fail_operation(
                TokenOperationType::ImageMerge,
                operation_id,
                true,
                "Failed to start image merge.",
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("Failed to start image merge. {REFUNDED_FAILURE_NOTE}")
            })));
        }
    };

    mark_processing(
        TokenOperationType::ImageMerge,
        operation_id,
        Some(prediction_id.clone()),
    )
    .await?;

    let poll = poll_prediction(
        replicate_token,
        &prediction_id,
        ai_config.replicate_timeout_seconds,
        ai_config.replicate_poll_interval_ms,
    )
    .await;

    let output = match poll {
        PollPredictionResult::Succeeded { output } => output,
        PollPredictionResult::Timeout | PollPredictionResult::PollError { .. } => {
            cancel_prediction(replicate_token, &prediction_id).await;
            fail_operation(
                TokenOperationType::ImageMerge,
                operation_id,
                false,
                "Image merge timed out and was canceled.",
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("Image merge timed out and was canceled. {BILLED_FAILURE_NOTE}")
            })));
        }
        PollPredictionResult::Failed { error } => {
            let msg = if is_moderation_error(&error) {
                "Content moderation flagged this image merge. Please try different images."
                    .to_owned()
            } else {
                format!("Image merge failed: {error}.")
            };
            fail_operation(TokenOperationType::ImageMerge, operation_id, false, &msg).await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("{msg} {BILLED_FAILURE_NOTE}")
            })));
        }
    };

    let Some(output_url) = extract_output_url(&output) else {
        fail_operation(
            TokenOperationType::ImageMerge,
            operation_id,
            false,
            "Replicate returned an invalid result.",
        )
        .await?;
        return Ok(Json(json!({
            "success": false,
            "error": format!("Replicate returned an invalid result. {BILLED_FAILURE_NOTE}")
        })));
    };

    let downloaded = match client::get(&output_url).timeout(60.seconds()).await {
        Ok(resp) if resp.successful() => resp.bytes().to_vec(),
        _ => {
            fail_operation(
                TokenOperationType::ImageMerge,
                operation_id,
                false,
                "Failed to download merged image.",
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("Failed to download merged image. {BILLED_FAILURE_NOTE}")
            })));
        }
    };

    let output_path = format!("ai-outputs/{session_id}/{operation_id}.png");
    let final_url = match put_blob(&output_path, &downloaded).await {
        Ok(url) => url,
        Err(_) => {
            fail_operation(
                TokenOperationType::ImageMerge,
                operation_id,
                false,
                "Failed to store merged image.",
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("Failed to store merged image. {BILLED_FAILURE_NOTE}")
            })));
        }
    };

    let completion = complete_operation(
        TokenOperationType::ImageMerge,
        operation_id,
        &user,
        guest_key.as_deref(),
        edit_key.as_deref(),
        final_url.clone(),
        output_path.clone(),
    )
    .await?;

    if completion != CompleteOutcome::Completed {
        let error = if completion == CompleteOutcome::AccessLost {
            "You no longer have access to this painting, so the result was discarded."
        } else {
            "This image merge was already finalized."
        };
        return Ok(Json(json!({ "success": false, "error": error })));
    }

    Ok(Json(json!({
        "success": true,
        "imageUrl": final_url,
        "storageId": output_path,
    })))
}

pub async fn remove_background(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    ai_config: Section<AiServices>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: RemoveBackgroundBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    if body.image_data.len() < 100 {
        return Ok(Json(json!({ "success": false, "error": "Image data is empty." })));
    }

    let Some(user) = auth.user().await? else {
        return Ok(Json(json!({
            "success": false,
            "error": "Please sign in to remove backgrounds."
        })));
    };

    let Some(replicate_token) = ai_config
        .replicate_api_token
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    else {
        return Ok(Json(json!({
            "success": false,
            "error": "Replicate API token not configured"
        })));
    };

    let begin = begin_operation(
        session_id,
        &user,
        guest_key.as_deref(),
        edit_key.as_deref(),
        BeginOperationSpec::BackgroundRemoval {
            target_layer_id: body.target_layer_id.clone(),
        },
    )
    .await?;

    let operation_id = match begin {
        BeginOperationOutcome::Started { operation_id } => operation_id,
        BeginOperationOutcome::InsufficientTokens => {
            return Ok(Json(json!({
                "success": false,
                "error": "Insufficient tokens. Background removal costs 1 token."
            })));
        }
        other => {
            return Ok(Json(json!({
                "success": false,
                "error": begin_error_message(&other)
            })));
        }
    };

    let created = create_prediction(
        replicate_token,
        BG_REMOVAL_MODEL_VERSION,
        json!({ "image": body.image_data }),
    )
    .await;

    let prediction_id = match created {
        CreatePredictionResult::Created { id } => id,
        CreatePredictionResult::Rejected { .. } => {
            fail_operation(
                TokenOperationType::BackgroundRemoval,
                operation_id,
                true,
                "Failed to start background removal.",
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("Failed to start background removal. {REFUNDED_FAILURE_NOTE}")
            })));
        }
    };

    mark_processing(
        TokenOperationType::BackgroundRemoval,
        operation_id,
        Some(prediction_id.clone()),
    )
    .await?;

    let poll = poll_prediction(
        replicate_token,
        &prediction_id,
        ai_config.replicate_timeout_seconds,
        ai_config.replicate_poll_interval_ms,
    )
    .await;

    let output = match poll {
        PollPredictionResult::Succeeded { output } => output,
        PollPredictionResult::Timeout | PollPredictionResult::PollError { .. } => {
            cancel_prediction(replicate_token, &prediction_id).await;
            fail_operation(
                TokenOperationType::BackgroundRemoval,
                operation_id,
                false,
                "Background removal timed out and was canceled.",
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("Background removal timed out and was canceled. {BILLED_FAILURE_NOTE}")
            })));
        }
        PollPredictionResult::Failed { error } => {
            let msg = if is_moderation_error(&error) {
                "Content moderation flagged this image. Please try a different image.".to_owned()
            } else {
                format!("Background removal failed: {error}.")
            };
            fail_operation(
                TokenOperationType::BackgroundRemoval,
                operation_id,
                false,
                &msg,
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("{msg} {BILLED_FAILURE_NOTE}")
            })));
        }
    };

    let Some(output_url) = extract_output_url(&output) else {
        fail_operation(
            TokenOperationType::BackgroundRemoval,
            operation_id,
            false,
            "Unexpected output format from Replicate.",
        )
        .await?;
        return Ok(Json(json!({
            "success": false,
            "error": format!("Unexpected output format from Replicate. {BILLED_FAILURE_NOTE}")
        })));
    };

    let downloaded = match client::get(&output_url).timeout(60.seconds()).await {
        Ok(resp) if resp.successful() => resp.bytes().to_vec(),
        _ => {
            fail_operation(
                TokenOperationType::BackgroundRemoval,
                operation_id,
                false,
                "Failed to save the background-removed image.",
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("Failed to save the background-removed image. {BILLED_FAILURE_NOTE}")
            })));
        }
    };

    let output_path = format!("ai-outputs/{session_id}/{operation_id}.png");
    let final_url = match put_blob(&output_path, &downloaded).await {
        Ok(url) => url,
        Err(_) => {
            fail_operation(
                TokenOperationType::BackgroundRemoval,
                operation_id,
                false,
                "Failed to save the background-removed image.",
            )
            .await?;
            return Ok(Json(json!({
                "success": false,
                "error": format!("Failed to save the background-removed image. {BILLED_FAILURE_NOTE}")
            })));
        }
    };

    let completion = complete_operation(
        TokenOperationType::BackgroundRemoval,
        operation_id,
        &user,
        guest_key.as_deref(),
        edit_key.as_deref(),
        final_url.clone(),
        output_path.clone(),
    )
    .await?;

    if completion != CompleteOutcome::Completed {
        let error = if completion == CompleteOutcome::AccessLost {
            "You no longer have access to this painting, so the result was discarded."
        } else {
            "This background removal was already finalized."
        };
        return Ok(Json(json!({ "success": false, "error": error })));
    }

    Ok(Json(json!({
        "success": true,
        "imageUrl": final_url,
        "storageId": output_path,
    })))
}

pub async fn session_generations(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let Some(session) = PaintingSession::find(session_id).await? else {
        return Ok(Json(json!([])));
    };
    let user = auth.user().await?;
    let (guest_key, edit_key) = extract_keys_from_request(&request);
    if !get_session_access(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
    )
    .can_read
    {
        return Ok(Json(json!([])));
    }

    let rows = AiGeneration::query()
        .filter(AiGeneration::session_id.eq(session_id) & AiGeneration::status.eq("completed"))
        .order_by(AiGeneration::created_at.desc())
        .limit(20)
        .get()
        .await?;

    let mut feed = Vec::new();
    for row in rows {
        let storage_path = if let Some(path) = row.generated_image_path {
            Some(path)
        } else if let Some(placed_id) = row.placed_image_id {
            AiGeneratedImage::find(placed_id)
                .await?
                .and_then(|img| img.storage_path)
        } else {
            None
        };

        let Some(path) = storage_path else {
            continue;
        };
        let Ok(url) = storage_url(&path).await else {
            continue;
        };

        feed.push(AiGenerationFeedItemDto {
            id: row.id.to_string(),
            prompt: row.prompt,
            result_image_url: url,
            generated_image_id: path,
            provider: row.provider,
            created_at: row.created_at.as_millisecond(),
        });
        if feed.len() >= 10 {
            break;
        }
    }

    Ok(Json(serde_json::to_value(feed)?))
}

pub async fn session_merges(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let Some(session) = PaintingSession::find(session_id).await? else {
        return Ok(Json(json!([])));
    };
    let user = auth.user().await?;
    let (guest_key, edit_key) = extract_keys_from_request(&request);
    if !get_session_access(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
    )
    .can_read
    {
        return Ok(Json(json!([])));
    }

    let merges = ImageMerge::query()
        .filter(ImageMerge::session_id.eq(session_id))
        .order_by(ImageMerge::created_at.desc())
        .limit(10)
        .get()
        .await?;

    let mut feed = Vec::with_capacity(merges.len());
    for row in merges {
        let fresh_url = if let Some(path) = row.merged_image_path.as_deref() {
            storage_url(path).await.ok()
        } else {
            row.result_image_url.clone()
        };
        feed.push(json!({
            "_id": row.id.to_string(),
            "sessionId": row.session_id.to_string(),
            "firstLayerId": row.first_layer_id,
            "secondLayerId": row.second_layer_id,
            "controlLayerId": row.control_layer_id,
            "mergeMode": row.merge_mode,
            "status": row.status,
            "resultImageUrl": fresh_url,
            "mergedImageId": row.merged_image_path,
            "error": row.error,
            "createdAt": row.created_at.as_millisecond(),
        }));
    }

    Ok(Json(json!(feed)))
}

pub async fn list_user_prompts(
    Query(query): Query<LimitQuery>,
    auth: Auth<User>,
) -> laravel::Result<Json<Value>> {
    let Some(user) = auth.user().await? else {
        return Ok(Json(json!([])));
    };
    let limit = query.limit.unwrap_or(20).clamp(1, 100);
    let rows = UserPrompt::query()
        .filter(UserPrompt::user_id.eq(user.id))
        .order_by(UserPrompt::last_used.desc())
        .limit(limit)
        .get()
        .await?;

    let dtos: Vec<_> = rows.iter().map(UserPrompt::to_dto).collect();
    Ok(Json(json!(dtos)))
}

pub async fn add_user_prompt(
    Authenticated(user): Authenticated<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let body: AddUserPromptBody = parse_json(&request)?;
    let prompt = body.prompt.trim().to_owned();
    if prompt.is_empty() || prompt.chars().count() > MAX_PROMPT_LENGTH {
        return Err(laravel::abort(422));
    }

    let now = laravel::now().timestamp();
    if let Some(mut existing) = UserPrompt::first_where(
        UserPrompt::user_id.eq(user.id) & UserPrompt::prompt.eq(&prompt),
    )
    .await?
    {
        let next_count = existing.usage_count + 1;
        update!(existing {
            usage_count: next_count,
            last_used: now,
        })
        .await?;
    } else {
        create!(UserPrompt {
            user_id: user.id,
            prompt,
            usage_count: 1_i64,
            last_used: now,
        })
        .await?;
    }

    Ok(Json(json!({ "ok": true })))
}

pub async fn clear_user_prompts(
    Authenticated(user): Authenticated<User>,
) -> laravel::Result<Json<Value>> {
    let deleted = UserPrompt::query()
        .filter(UserPrompt::user_id.eq(user.id))
        .delete()
        .await?;
    Ok(Json(json!({ "deleted": deleted })))
}
