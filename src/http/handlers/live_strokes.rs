use laravel::auth::Auth;
use laravel::db::Json as DbJson;
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::session_access::{assert_can_modify_session, get_session_access};
use crate::events::broadcast_session_update;
use crate::http::handlers::{extract_keys_from_request, parse_json, parse_json_or_default};
use crate::models::{LiveStroke, PaintPoint, PaintingSession, User};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertLiveStrokeBody {
    pub user_id: Option<String>,
    pub guest_id: Option<String>,
    pub user_color: String,
    pub user_name: String,
    pub points: Vec<PaintPoint>,
    pub brush_color: String,
    pub brush_size: f64,
    pub opacity: f64,
    pub color_mode: Option<String>,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearLiveStrokeBody {
    pub guest_id: Option<String>,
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

    let cutoff = laravel::now() - 30.seconds();
    let rows = LiveStroke::query()
        .filter(
            LiveStroke::session_id.eq(session_id) & LiveStroke::last_updated.gt(cutoff),
        )
        .get()
        .await?;

    let dtos: Vec<_> = rows.iter().map(LiveStroke::to_dto).collect();
    Ok(Json(json!(dtos)))
}

pub async fn upsert(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: UpsertLiveStrokeBody = parse_json(&request)?;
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

    if let Some(supplied) = body.user_id.as_deref() {
        let expected = user.as_ref().map(|u| u.id.to_string());
        if expected.as_deref() != Some(supplied) {
            return Err(laravel::abort(403));
        }
    }

    let color_mode = match body.color_mode.as_deref() {
        Some("rainbow") => "rainbow".to_owned(),
        _ => "solid".to_owned(),
    };
    let user_name: String = body.user_name.trim().chars().take(120).collect();
    let user_name = if user_name.is_empty() {
        "Anonymous".to_owned()
    } else {
        user_name
    };
    let brush_size = if body.brush_size.is_finite() {
        body.brush_size.clamp(0.1, 500.0)
    } else {
        4.0
    };
    let opacity = if body.opacity.is_finite() {
        body.opacity.clamp(0.0, 1.0)
    } else {
        1.0
    };
    let now = laravel::now().timestamp();

    let existing = if let Some(u) = &user {
        LiveStroke::first_where(
            LiveStroke::session_id.eq(session_id) & LiveStroke::user_id.eq(u.id),
        )
        .await?
    } else if let Some(gid) = body.guest_id.as_deref().filter(|g| !g.is_empty()) {
        LiveStroke::first_where(
            LiveStroke::session_id.eq(session_id) & LiveStroke::guest_id.eq(gid),
        )
        .await?
    } else {
        return Ok(Json(json!(null)));
    };

    if let Some(mut row) = existing {
        update!(row {
            user_color: body.user_color,
            user_name,
            points: DbJson(body.points),
            brush_color: body.brush_color,
            brush_size,
            opacity,
            color_mode,
            last_updated: now,
        })
        .await?;
    } else {
        create!(LiveStroke {
            session_id,
            user_id: user.as_ref().map(|u| u.id),
            guest_id: if user.is_some() { None } else { body.guest_id },
            user_color: body.user_color,
            user_name,
            points: DbJson(body.points),
            brush_color: body.brush_color,
            brush_size,
            opacity,
            color_mode,
            last_updated: now,
        })
        .await?;
    }

    broadcast_session_update(session_id, "liveStrokes", json!({})).await;
    Ok(Json(json!(null)))
}

pub async fn clear_self(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: ClearLiveStrokeBody = parse_json_or_default(&request);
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

    if let Some(u) = &user {
        LiveStroke::query()
            .filter(LiveStroke::session_id.eq(session_id) & LiveStroke::user_id.eq(u.id))
            .delete()
            .await?;
    } else if let Some(gid) = body.guest_id.as_deref().filter(|g| !g.is_empty()) {
        LiveStroke::query()
            .filter(LiveStroke::session_id.eq(session_id) & LiveStroke::guest_id.eq(gid))
            .delete()
            .await?;
    }

    broadcast_session_update(session_id, "liveStrokes", json!({})).await;
    Ok(Json(json!(null)))
}

pub async fn clear_all(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, _) = extract_keys_from_request(&request);
    let body: ClearLiveStrokeBody = parse_json_or_default(&request);
    let guest_key = body.guest_key.or(hdr_guest);
    let session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(&session, user.as_ref(), guest_key.as_deref(), None, true)?;

    LiveStroke::query()
        .filter(LiveStroke::session_id.eq(session_id))
        .delete()
        .await?;

    broadcast_session_update(session_id, "liveStrokes", json!({})).await;
    Ok(Json(json!(null)))
}
