use laravel::auth::Auth;
use laravel::db;
use laravel::http::StatusCode;
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::layers::{max_layer_order, normalize_all_layer_orders, reorder_layer};
use crate::actions::strokes::prune_dangling_redo_entries;
use crate::actions::session_access::{
    assert_can_modify_session, generate_secret_hex, get_session_access,
    is_well_formed_upload_token, keys_match, sha256_hex,
};
use crate::actions::storage_lifecycle::{
    delete_storage_if_unreferenced, put_blob, resolve_ai_output_owner, storage_url,
    transfer_ai_output_to_layer,
};
use crate::events::broadcast_session_update;
use crate::http::handlers::{extract_keys_from_request, json_response, parse_json, parse_json_or_default};
use crate::models::{
    AiGeneratedImage, DeletedStroke, ImageUploadIntent, PaintingSession, Stroke, UploadedImage,
    User,
};
use crate::services::image_validation::{
    MAX_AI_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION, MAX_OPEN_UPLOAD_INTENTS, MAX_UPLOAD_BYTES,
    MAX_UPLOAD_INTENTS_PER_WINDOW, UPLOAD_INTENT_TTL_SECS, UPLOAD_RATE_WINDOW_SECS,
    fit_cover_scale, inspect_image_bytes, sanitize_canvas_dimension, sanitize_filename,
    validate_image_dimensions,
};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadIntentBody {
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitUploadBody {
    pub intent_id: Uuid,
    pub upload_token: String,
    pub filename: String,
    pub x: f64,
    pub y: f64,
    pub canvas_width: Option<f64>,
    pub canvas_height: Option<f64>,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddAiImageBody {
    pub storage_id: String,
    pub image_url: Option<String>,
    pub width: f64,
    pub height: f64,
    pub canvas_width: Option<f64>,
    pub canvas_height: Option<f64>,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTransformBody {
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub scale: Option<f64>,
    pub scale_x: Option<f64>,
    pub scale_y: Option<f64>,
    pub rotation: Option<f64>,
    pub opacity: Option<f64>,
    pub layer_order: Option<i32>,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

fn upload_rate_key(session: &PaintingSession, user: Option<&User>, guest_key: Option<&str>) -> String {
    if let Some(u) = user {
        return format!("user:{}", u.id);
    }
    if let (Some(expected), Some(provided)) = (session.guest_owner_key.as_deref(), guest_key)
        && keys_match(expected, provided)
    {
        return format!("guest:{}", session.id);
    }
    format!("anon:{}", session.id)
}

fn json_status(status: StatusCode, payload: Value) -> Response {
    json_response(status, payload)
}

pub async fn index(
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

    let uploaded = UploadedImage::query()
        .filter(UploadedImage::session_id.eq(session_id))
        .get()
        .await?;
    let ai_images = AiGeneratedImage::query()
        .filter(AiGeneratedImage::session_id.eq(session_id))
        .get()
        .await?;

    let mut combined = Vec::with_capacity(uploaded.len() + ai_images.len());
    for img in uploaded {
        let url = storage_url(&img.storage_path).await.ok();
        combined.push(img.to_dto(url));
    }
    for img in ai_images {
        let fresh_url = match img.storage_path.as_deref() {
            Some(path) => storage_url(path).await.ok(),
            None => None,
        };
        combined.push(img.to_dto(fresh_url));
    }

    combined.sort_by_key(|item| item.layer_order);
    Ok(Json(serde_json::to_value(combined)?))
}

pub async fn create_upload_intent(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Response> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: UploadIntentBody = parse_json_or_default(&request);
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    let session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
        false,
    )?;

    let now = laravel::now().timestamp();
    let rate_key = upload_rate_key(&session, user.as_ref(), guest_key.as_deref());
    let window_start = (laravel::now() - UPLOAD_RATE_WINDOW_SECS.seconds()).timestamp();

    let recent = ImageUploadIntent::query()
        .filter(
            ImageUploadIntent::rate_key.eq(&rate_key)
                & ImageUploadIntent::created_at.gt(window_start),
        )
        .limit(MAX_UPLOAD_INTENTS_PER_WINDOW as u64)
        .get()
        .await?;

    if recent.len() >= MAX_UPLOAD_INTENTS_PER_WINDOW {
        return Ok(json_status(
            StatusCode::TOO_MANY_REQUESTS,
            json!({ "error": "Too many image uploads. Please try again later." }),
        ));
    }

    let open = recent
        .iter()
        .filter(|intent| intent.consumed_at.is_none() && intent.expires_at >= now)
        .count();
    if open >= MAX_OPEN_UPLOAD_INTENTS {
        return Ok(json_status(
            StatusCode::TOO_MANY_REQUESTS,
            json!({ "error": "Too many uploads in progress. Please wait for them to finish and try again." }),
        ));
    }

    let upload_token = generate_secret_hex(32);
    let expires_at = (laravel::now() + UPLOAD_INTENT_TTL_SECS.seconds()).timestamp();
    let intent = create!(ImageUploadIntent {
        session_id,
        user_id: user.as_ref().map(|u| u.id),
        expires_at,
        upload_token_hash: sha256_hex(&upload_token),
        rate_key,
    })
    .await?;

    Ok(json_status(
        StatusCode::OK,
        json!({
            "intentId": intent.id.to_string(),
            "uploadToken": upload_token,
            "expiresAt": expires_at.as_millisecond(),
            "maxBytes": MAX_UPLOAD_BYTES,
        }),
    ))
}

/// `POST /api/uploads/image` — validates the single-use upload token, inspects
/// binary magic headers (PNG/JPEG/GIF/WebP), enforces byte and dimension caps,
/// stores the blob, and attaches it atomically to the upload intent.
pub async fn upload_bytes(request: Request) -> laravel::Result<Response> {
    let raw_intent = request.header("x-upload-intent").unwrap_or("");
    let upload_token = request.header("x-upload-token").unwrap_or("");

    let Ok(intent_id) = raw_intent.parse::<Uuid>() else {
        return Ok(json_status(
            StatusCode::FORBIDDEN,
            json!({ "error": "Invalid upload token" }),
        ));
    };
    if !is_well_formed_upload_token(upload_token) {
        return Ok(json_status(
            StatusCode::FORBIDDEN,
            json!({ "error": "Invalid upload token" }),
        ));
    }

    let token_hash = sha256_hex(upload_token);
    let Some(intent) = ImageUploadIntent::find(intent_id).await? else {
        return Ok(json_status(
            StatusCode::FORBIDDEN,
            json!({ "error": "Invalid upload token" }),
        ));
    };
    if !keys_match(&intent.upload_token_hash, &token_hash) {
        return Ok(json_status(
            StatusCode::FORBIDDEN,
            json!({ "error": "Invalid upload token" }),
        ));
    }
    if intent.consumed_at.is_some() {
        return Ok(json_status(
            StatusCode::CONFLICT,
            json!({ "error": "Upload intent already used" }),
        ));
    }
    if intent.storage_path.is_some() {
        return Ok(json_status(
            StatusCode::CONFLICT,
            json!({ "error": "An image was already uploaded for this intent" }),
        ));
    }
    let now = laravel::now().timestamp();
    if now > intent.expires_at {
        return Ok(json_status(
            StatusCode::GONE,
            json!({ "error": "Upload intent expired" }),
        ));
    }
    let Some(session) = PaintingSession::find(intent.session_id).await? else {
        return Ok(json_status(
            StatusCode::NOT_FOUND,
            json!({ "error": "Session not found" }),
        ));
    };
    if session.deleted_at.is_some() {
        return Ok(json_status(
            StatusCode::NOT_FOUND,
            json!({ "error": "Session not found" }),
        ));
    }

    let bytes = request.content().map(|b| b.as_ref()).unwrap_or(&[]);
    if bytes.is_empty() {
        return Ok(json_status(
            StatusCode::BAD_REQUEST,
            json!({ "error": "Uploaded file is empty" }),
        ));
    }
    if bytes.len() > MAX_UPLOAD_BYTES {
        return Ok(json_status(
            StatusCode::PAYLOAD_TOO_LARGE,
            json!({ "error": "Image must be at most 5MB" }),
        ));
    }

    let Some(decoded) = inspect_image_bytes(bytes) else {
        return Ok(json_status(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            json!({ "error": "Uploaded file is not a valid PNG, JPEG, GIF, or WebP image" }),
        ));
    };

    if decoded.width > MAX_IMAGE_DIMENSION || decoded.height > MAX_IMAGE_DIMENSION {
        return Ok(json_status(
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({ "error": format!("Image dimensions must not exceed {MAX_IMAGE_DIMENSION}px") }),
        ));
    }

    let storage_path = format!(
        "uploads/{}/{}.{}",
        intent.session_id,
        laravel::str::uuid7(),
        decoded.extension
    );
    let _ = put_blob(&storage_path, bytes).await?;

    enum BindOutcome {
        Bound,
        AlreadyConsumed,
        AlreadyUploaded,
        Expired,
        NotFound,
    }

    let outcome = db::transaction(async |_| {
        let Some(mut fresh_intent) = ImageUploadIntent::find(intent_id).await? else {
            return Ok(BindOutcome::NotFound);
        };
        if fresh_intent.consumed_at.is_some() {
            return Ok(BindOutcome::AlreadyConsumed);
        }
        if fresh_intent.storage_path.is_some() {
            return Ok(BindOutcome::AlreadyUploaded);
        }
        if now > fresh_intent.expires_at {
            return Ok(BindOutcome::Expired);
        }
        update!(fresh_intent {
            storage_path: Some(storage_path.clone()),
            uploaded_at: Some(now),
            mime_type: Some(decoded.mime_type.to_owned()),
            width: Some(decoded.width),
            height: Some(decoded.height),
        })
        .await?;
        Ok(BindOutcome::Bound)
    })
    .await?;

    match outcome {
        BindOutcome::Bound => Ok(json_status(
            StatusCode::OK,
            json!({
                "ok": true,
                "mimeType": decoded.mime_type,
                "width": decoded.width,
                "height": decoded.height,
            }),
        )),
        BindOutcome::AlreadyConsumed => {
            let _ = delete_storage_if_unreferenced(&storage_path).await;
            Ok(json_status(
                StatusCode::CONFLICT,
                json!({ "error": "Upload intent already used" }),
            ))
        }
        BindOutcome::AlreadyUploaded => {
            let _ = delete_storage_if_unreferenced(&storage_path).await;
            Ok(json_status(
                StatusCode::CONFLICT,
                json!({ "error": "An image was already uploaded for this intent" }),
            ))
        }
        BindOutcome::Expired => {
            let _ = delete_storage_if_unreferenced(&storage_path).await;
            Ok(json_status(
                StatusCode::GONE,
                json!({ "error": "Upload intent expired" }),
            ))
        }
        BindOutcome::NotFound => {
            let _ = delete_storage_if_unreferenced(&storage_path).await;
            Ok(json_status(
                StatusCode::FORBIDDEN,
                json!({ "error": "Invalid upload token" }),
            ))
        }
    }
}

pub async fn commit_upload(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Response> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: CommitUploadBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    let session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
        false,
    )?;

    if !body.x.is_finite() || !body.y.is_finite() {
        return Ok(json_status(
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({ "error": "Image position must be finite numbers" }),
        ));
    }

    let user_id = user.as_ref().map(|u| u.id);
    let canvas_w = sanitize_canvas_dimension(body.canvas_width, f64::from(session.canvas_width));
    let canvas_h = sanitize_canvas_dimension(body.canvas_height, f64::from(session.canvas_height));
    let token_hash = sha256_hex(&body.upload_token);
    let filename = sanitize_filename(&body.filename);
    let pos_x = body.x;
    let pos_y = body.y;
    let intent_id = body.intent_id;

    enum CommitOutcome {
        Committed(Box<UploadedImage>),
        Invalid,
        Forbidden,
        AlreadyUsed,
        Expired,
        NoBytes,
    }

    let outcome = db::transaction(async |_| {
        let Some(mut intent) = ImageUploadIntent::find(intent_id).await? else {
            return Ok(CommitOutcome::Invalid);
        };

        if intent.session_id != session_id || !keys_match(&intent.upload_token_hash, &token_hash) {
            return Ok(CommitOutcome::Invalid);
        }

        if intent.user_id != user_id {
            return Ok(CommitOutcome::Forbidden);
        }

        if intent.consumed_at.is_some() {
            return Ok(CommitOutcome::AlreadyUsed);
        }

        let now = laravel::now().timestamp();
        if now > intent.expires_at {
            return Ok(CommitOutcome::Expired);
        }

        let (Some(storage_path), Some(mime_type), Some(width), Some(height)) = (
            intent.storage_path.clone(),
            intent.mime_type.clone(),
            intent.width,
            intent.height,
        ) else {
            return Ok(CommitOutcome::NoBytes);
        };

        let scale = fit_cover_scale(f64::from(width), f64::from(height), canvas_w, canvas_h);
        let next_order = max_layer_order(session_id).await? + 1;

        update!(intent {
            consumed_at: Some(now),
        })
        .await?;

        let uploaded = create!(UploadedImage {
            session_id,
            user_id,
            storage_path,
            filename: filename.clone(),
            mime_type,
            width,
            height,
            x: pos_x,
            y: pos_y,
            scale,
            scale_x: Some(scale),
            scale_y: Some(scale),
            rotation: 0.0_f64,
            opacity: 1.0_f64,
            layer_order: next_order,
        })
        .await?;

        Ok(CommitOutcome::Committed(Box::new(uploaded)))
    })
    .await?;

    let uploaded = match outcome {
        CommitOutcome::Committed(uploaded) => uploaded,
        CommitOutcome::Invalid => {
            return Ok(json_status(
                StatusCode::BAD_REQUEST,
                json!({ "error": "Invalid upload intent" }),
            ));
        }
        CommitOutcome::Forbidden => {
            return Err(laravel::abort(403));
        }
        CommitOutcome::AlreadyUsed => {
            return Ok(json_status(
                StatusCode::CONFLICT,
                json!({ "error": "Upload intent already used" }),
            ));
        }
        CommitOutcome::Expired => {
            return Ok(json_status(
                StatusCode::GONE,
                json!({ "error": "Upload intent expired" }),
            ));
        }
        CommitOutcome::NoBytes => {
            return Ok(json_status(
                StatusCode::BAD_REQUEST,
                json!({ "error": "No image bytes uploaded for this intent" }),
            ));
        }
    };

    let url = storage_url(&uploaded.storage_path).await.ok();
    let dto = uploaded.to_dto(url);
    broadcast_session_update(session_id, "images", json!({ "image": dto })).await;

    Ok(json_status(
        StatusCode::OK,
        json!({
            "imageId": uploaded.id.to_string(),
            "image": dto,
        }),
    ))
}

pub async fn store_ai_image(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Response> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: AddAiImageBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    let session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
        false,
    )?;

    let (width, height) = match validate_image_dimensions(body.width, body.height, MAX_AI_IMAGE_DIMENSION) {
        Ok(dims) => dims,
        Err(msg) => {
            return Ok(json_status(
                StatusCode::UNPROCESSABLE_ENTITY,
                json!({ "error": msg }),
            ));
        }
    };

    let Some(owner) = resolve_ai_output_owner(session_id, &body.storage_id).await? else {
        return Ok(json_status(
            StatusCode::FORBIDDEN,
            json!({ "error": "Storage object does not belong to an AI output for this session" }),
        ));
    };

    let resolved_url = storage_url(&body.storage_id).await?;
    let canvas_w = sanitize_canvas_dimension(body.canvas_width, f64::from(session.canvas_width));
    let canvas_h = sanitize_canvas_dimension(body.canvas_height, f64::from(session.canvas_height));
    let scale = fit_cover_scale(f64::from(width), f64::from(height), canvas_w, canvas_h);
    let x = canvas_w / 2.0;
    let y = canvas_h / 2.0;
    let next_order = max_layer_order(session_id).await? + 1;

    let ai_image = create!(AiGeneratedImage {
        session_id,
        image_url: resolved_url.clone(),
        storage_path: Some(body.storage_id),
        width,
        height,
        x,
        y,
        scale,
        scale_x: Some(scale),
        scale_y: Some(scale),
        rotation: 0.0_f64,
        opacity: 1.0_f64,
        layer_order: next_order,
    })
    .await?;

    transfer_ai_output_to_layer(owner, ai_image.id).await?;

    let dto = ai_image.to_dto(Some(resolved_url));
    broadcast_session_update(session_id, "images", json!({ "image": dto })).await;

    Ok(json_status(
        StatusCode::OK,
        json!({
            "imageId": ai_image.id.to_string(),
            "image": dto,
        }),
    ))
}

fn validate_transform_floats(body: &UpdateTransformBody) -> laravel::Result<()> {
    for val in [
        body.x,
        body.y,
        body.scale,
        body.scale_x,
        body.scale_y,
        body.rotation,
        body.opacity,
    ]
    .into_iter()
    .flatten()
    {
        if !val.is_finite() {
            return Err(laravel::abort(422));
        }
    }
    Ok(())
}

pub async fn update_uploaded(
    Params(image_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: UpdateTransformBody = parse_json(&request)?;
    validate_transform_floats(&body)?;
    let guest_key = body.guest_key.clone().or(hdr_guest);
    let edit_key = body.edit_key.clone().or(hdr_edit);

    if let Some(mut img) = UploadedImage::find(image_id).await? {
        let session = PaintingSession::find(img.session_id).await?.or_abort(404)?;
        let user = auth.user().await?;
        assert_can_modify_session(
            &session,
            user.as_ref(),
            guest_key.as_deref(),
            edit_key.as_deref(),
            false,
        )?;

        let session_id = img.session_id;
        let x = body.x.unwrap_or(img.x);
        let y = body.y.unwrap_or(img.y);
        let scale = body.scale.unwrap_or(img.scale);
        let scale_x = body.scale_x.or(body.scale).or(img.scale_x);
        let scale_y = body.scale_y.or(body.scale).or(img.scale_y);
        let rotation = body.rotation.unwrap_or(img.rotation);
        let opacity = body.opacity.unwrap_or(img.opacity).clamp(0.0, 1.0);

        update!(img {
            x,
            y,
            scale,
            scale_x,
            scale_y,
            rotation,
            opacity,
        })
        .await?;

        if let Some(new_order) = body.layer_order {
            reorder_layer(session_id, &image_id.to_string(), new_order).await?;
            broadcast_session_update(session_id, "layers", json!({})).await;
        }

        broadcast_session_update(session_id, "images", json!({})).await;
        return Ok(Json(json!({ "ok": true })));
    }

    // Also allow updating AI images through the shared transform endpoint.
    update_ai_inner(image_id, auth, body, guest_key, edit_key).await
}

pub async fn update_ai(
    Params(image_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: UpdateTransformBody = parse_json(&request)?;
    validate_transform_floats(&body)?;
    let guest_key = body.guest_key.clone().or(hdr_guest);
    let edit_key = body.edit_key.clone().or(hdr_edit);

    update_ai_inner(image_id, auth, body, guest_key, edit_key).await
}

async fn update_ai_inner(
    image_id: Uuid,
    auth: Auth<User>,
    body: UpdateTransformBody,
    guest_key: Option<String>,
    edit_key: Option<String>,
) -> laravel::Result<Json<Value>> {
    let mut img = AiGeneratedImage::find(image_id).await?.or_abort(404)?;
    let session = PaintingSession::find(img.session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
        false,
    )?;

    let session_id = img.session_id;
    let x = body.x.unwrap_or(img.x);
    let y = body.y.unwrap_or(img.y);
    let scale = body.scale.unwrap_or(img.scale);
    let scale_x = body.scale_x.or(body.scale).or(img.scale_x);
    let scale_y = body.scale_y.or(body.scale).or(img.scale_y);
    let rotation = body.rotation.unwrap_or(img.rotation);
    let opacity = body.opacity.unwrap_or(img.opacity).clamp(0.0, 1.0);

    update!(img {
        x,
        y,
        scale,
        scale_x,
        scale_y,
        rotation,
        opacity,
    })
    .await?;

    if let Some(new_order) = body.layer_order {
        reorder_layer(session_id, &image_id.to_string(), new_order).await?;
        broadcast_session_update(session_id, "layers", json!({})).await;
    }

    broadcast_session_update(session_id, "images", json!({})).await;
    Ok(Json(json!({ "ok": true })))
}

pub async fn destroy_uploaded(
    Params(image_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, _) = extract_keys_from_request(&request);
    let img = UploadedImage::find(image_id).await?.or_abort(404)?;
    let session = PaintingSession::find(img.session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(&session, user.as_ref(), hdr_guest.as_deref(), None, true)?;

    let session_id = img.session_id;
    let path = img.storage_path.clone();

    db::transaction(async |_| {
        Stroke::query()
            .filter(Stroke::session_id.eq(session_id) & Stroke::layer_id.eq(image_id))
            .delete()
            .await?;
        DeletedStroke::query()
            .filter(DeletedStroke::session_id.eq(session_id) & DeletedStroke::layer_id.eq(image_id))
            .delete()
            .await?;

        img.delete().await?;
        prune_dangling_redo_entries(session_id).await?;
        normalize_all_layer_orders(session_id).await?;
        Ok(())
    })
    .await?;

    let _ = delete_storage_if_unreferenced(&path).await;

    broadcast_session_update(session_id, "images", json!({})).await;
    broadcast_session_update(session_id, "layers", json!({})).await;
    broadcast_session_update(session_id, "strokes", json!({})).await;

    Ok(Json(json!({ "ok": true })))
}

pub async fn destroy_ai(
    Params(image_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, _) = extract_keys_from_request(&request);
    let img = AiGeneratedImage::find(image_id).await?.or_abort(404)?;
    let session = PaintingSession::find(img.session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(&session, user.as_ref(), hdr_guest.as_deref(), None, true)?;

    let session_id = img.session_id;
    let path = img.storage_path.clone();

    db::transaction(async |_| {
        Stroke::query()
            .filter(Stroke::session_id.eq(session_id) & Stroke::layer_id.eq(image_id))
            .delete()
            .await?;
        DeletedStroke::query()
            .filter(DeletedStroke::session_id.eq(session_id) & DeletedStroke::layer_id.eq(image_id))
            .delete()
            .await?;

        img.delete().await?;
        prune_dangling_redo_entries(session_id).await?;
        normalize_all_layer_orders(session_id).await?;
        Ok(())
    })
    .await?;

    if let Some(path) = path {
        let _ = delete_storage_if_unreferenced(&path).await;
    }

    broadcast_session_update(session_id, "images", json!({})).await;
    broadcast_session_update(session_id, "layers", json!({})).await;
    broadcast_session_update(session_id, "strokes", json!({})).await;

    Ok(Json(json!({ "ok": true })))
}
