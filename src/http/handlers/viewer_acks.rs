use laravel::auth::Auth;
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::session_access::{assert_can_modify_session, get_session_access};
use crate::http::handlers::{extract_keys_from_request, parse_json, query_param_any};
use crate::models::{PaintingSession, User, ViewerState};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertViewerBody {
    pub viewer_id: String,
    pub last_acked_stroke_order: i64,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveViewerBody {
    pub viewer_id: String,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

pub async fn show(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let Some(session) = PaintingSession::find(session_id).await? else {
        return Ok(Json(json!(null)));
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
        return Ok(Json(json!(null)));
    }

    let viewer_id = query_param_any(&request, &["viewerId", "viewer_id"]);

    let Some(viewer_id) = viewer_id else {
        return Ok(Json(json!(null)));
    };

    let state = ViewerState::first_where(
        ViewerState::session_id.eq(session_id) & ViewerState::viewer_id.eq(&viewer_id),
    )
    .await?;

    Ok(Json(match state {
        Some(row) => serde_json::to_value(row.to_dto())?,
        None => json!(null),
    }))
}

pub async fn upsert(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: UpsertViewerBody = parse_json(&request)?;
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
    if let Some(u) = &user
        && body.viewer_id != u.id.to_string()
    {
        return Err(laravel::abort(403));
    }

    let order = body.last_acked_stroke_order.max(0);
    if let Some(mut existing) = ViewerState::first_where(
        ViewerState::session_id.eq(session_id) & ViewerState::viewer_id.eq(&body.viewer_id),
    )
    .await?
    {
        if order == 0 || order > existing.last_acked_stroke_order {
            update!(existing {
                last_acked_stroke_order: order,
            })
            .await?;
        }
    } else {
        create!(ViewerState {
            session_id,
            viewer_id: body.viewer_id,
            last_acked_stroke_order: order,
        })
        .await?;
    }

    Ok(Json(json!(null)))
}

pub async fn destroy(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: RemoveViewerBody = parse_json(&request)?;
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
    if let Some(u) = &user
        && body.viewer_id != u.id.to_string()
    {
        return Err(laravel::abort(403));
    }

    ViewerState::query()
        .filter(
            ViewerState::session_id.eq(session_id) & ViewerState::viewer_id.eq(&body.viewer_id),
        )
        .delete()
        .await?;

    Ok(Json(json!(null)))
}
