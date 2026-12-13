use laravel::auth::Auth;
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::session_access::{assert_can_modify_session, get_session_access};
use crate::actions::strokes::{
    self, NewStrokeInput,
};
use crate::events::broadcast_session_update;
use crate::http::handlers::{
    extract_keys_from_request, parse_json, parse_json_or_default, query_param_any,
};
use crate::models::{PaintPoint, PaintingSession, Stroke, User};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddStrokeBody {
    pub layer_id: Option<String>,
    pub user_id: Option<String>,
    pub user_color: String,
    pub points: Vec<PaintPoint>,
    pub brush_color: String,
    pub brush_size: f64,
    pub opacity: f64,
    pub is_eraser: Option<bool>,
    pub color_mode: Option<String>,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessBody {
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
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

    let after_stroke_order = query_param_any(&request, &["afterStrokeOrder", "after_stroke_order"])
        .and_then(|v| v.parse::<i64>().ok());
    let raw_layer_id = query_param_any(&request, &["layerId", "layer_id"]);

    let mut q = Stroke::query().filter(Stroke::session_id.eq(session_id));
    if let Some(after) = after_stroke_order {
        q = q.filter(Stroke::stroke_order.gt(after));
    }
    if let Some(raw_layer) = raw_layer_id.as_deref()
        && let Ok(layer_uuid) = raw_layer.parse::<Uuid>()
    {
        q = q.filter(Stroke::layer_id.eq(layer_uuid));
    }

    let list = q.order_by(Stroke::stroke_order.asc()).get().await?;
    let dtos: Vec<_> = list.iter().map(Stroke::to_dto).collect();
    Ok(Json(json!(dtos)))
}

pub async fn store(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: AddStrokeBody = parse_json(&request)?;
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

    if let Some(supplied_uid) = body.user_id.as_deref() {
        let expected = user.as_ref().map(|u| u.id.to_string());
        if expected.as_deref() != Some(supplied_uid) {
            return Err(laravel::abort(403));
        }
    }

    if body.points.is_empty()
        || !body.brush_size.is_finite()
        || !body.opacity.is_finite()
        || body
            .points
            .iter()
            .any(|p| !p.x.is_finite() || !p.y.is_finite())
    {
        return Err(laravel::abort(422));
    }

    let brush_size = body.brush_size.clamp(0.1, 500.0);
    let opacity = body.opacity.clamp(0.0, 1.0);

    let layer_id = match body.layer_id.as_deref() {
        Some(raw) if !raw.is_empty() => Some(raw.parse::<Uuid>().map_err(|_| laravel::abort(422))?),
        _ => None,
    };

    let color_mode = match body.color_mode.as_deref() {
        Some("rainbow") => "rainbow".to_owned(),
        _ => "solid".to_owned(),
    };

    let (stroke, default_layer_created) = strokes::add_stroke(
        session_id,
        NewStrokeInput {
            layer_id,
            user_id: user.as_ref().map(|u| u.id),
            user_color: body.user_color,
            points: body.points,
            brush_color: body.brush_color,
            brush_size,
            opacity,
            is_eraser: body.is_eraser.unwrap_or(false),
            color_mode,
        },
    )
    .await?;

    let dto = stroke.to_dto();
    broadcast_session_update(session_id, "strokes", json!({ "stroke": dto })).await;
    if default_layer_created {
        broadcast_session_update(session_id, "layers", json!({})).await;
    }

    Ok(Json(json!({
        "strokeId": stroke.id.to_string(),
        "stroke": stroke.to_dto(),
    })))
}

pub async fn undo(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: AccessBody = parse_json_or_default(&request);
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

    let undone = strokes::undo_last(session_id).await?;
    if undone {
        broadcast_session_update(session_id, "strokes", json!({ "action": "undo" })).await;
    }

    Ok(Json(json!({ "undone": undone })))
}

pub async fn redo(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: AccessBody = parse_json_or_default(&request);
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

    let redone = strokes::redo_last(session_id).await?;
    if redone {
        broadcast_session_update(session_id, "strokes", json!({ "action": "redo" })).await;
    }

    Ok(Json(json!({ "redone": redone })))
}

pub async fn clear(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, _) = extract_keys_from_request(&request);
    let body: AccessBody = parse_json_or_default(&request);
    let guest_key = body.guest_key.or(hdr_guest);

    let session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(&session, user.as_ref(), guest_key.as_deref(), None, true)?;

    let cleared = strokes::clear_session(session_id).await?;
    if cleared {
        broadcast_session_update(session_id, "strokes", json!({ "action": "clear" })).await;
    }

    Ok(Json(json!({ "cleared": cleared })))
}

pub async fn destroy(
    Params(stroke_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, _) = extract_keys_from_request(&request);
    let stroke = Stroke::find(stroke_id).await?.or_abort(404)?;
    let session = PaintingSession::find(stroke.session_id)
        .await?
        .or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(&session, user.as_ref(), hdr_guest.as_deref(), None, true)?;

    let session_id = stroke.session_id;
    strokes::delete_stroke(stroke).await?;
    broadcast_session_update(session_id, "strokes", json!({ "action": "delete" })).await;

    Ok(Json(json!({ "deleted": true })))
}

pub async fn availability(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let Some(session) = PaintingSession::find(session_id).await? else {
        return Ok(Json(json!({
            "canUndo": false,
            "canRedo": false,
            "strokeCount": 0,
            "deletedCount": 0,
            "cacheWarmed": true,
        })));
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
        return Ok(Json(json!({
            "canUndo": false,
            "canRedo": false,
            "strokeCount": 0,
            "deletedCount": 0,
            "cacheWarmed": true,
        })));
    }

    let info = strokes::undo_redo_availability(&session).await?;
    Ok(Json(serde_json::to_value(info)?))
}
