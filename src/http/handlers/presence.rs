use laravel::auth::Auth;
use laravel::http::StatusCode;
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::session_access::{generate_secret_hex, get_session_access, keys_match};
use crate::events::broadcast_session_update;
use crate::http::handlers::{extract_keys_from_request, parse_json, parse_json_or_default};
use crate::models::{LiveStroke, PaintingSession, User, UserPresence};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertPresenceBody {
    pub guest_id: Option<String>,
    pub user_color: String,
    pub user_name: String,
    pub cursor_x: f64,
    pub cursor_y: f64,
    pub is_drawing: bool,
    pub current_tool: String,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeavePresenceBody {
    pub guest_id: Option<String>,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeaconLeaveBody {
    pub session_id: String,
    pub presence_id: String,
    pub leave_token: String,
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

    let cutoff = laravel::now() - 5.minutes();
    let rows = UserPresence::query()
        .filter(
            UserPresence::session_id.eq(session_id) & UserPresence::last_seen.gt(cutoff),
        )
        .get()
        .await?;

    let dtos: Vec<_> = rows.iter().map(UserPresence::to_dto).collect();
    Ok(Json(json!(dtos)))
}

pub async fn upsert(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: UpsertPresenceBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    let Some(session) = PaintingSession::find(session_id).await? else {
        return Ok(Json(json!(null)));
    };
    let user = auth.user().await?;
    let access = get_session_access(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
    );
    if !access.can_edit {
        return Ok(Json(json!(null)));
    }

    let user_name: String = body.user_name.trim().chars().take(120).collect();
    let user_name = if user_name.is_empty() {
        "Anonymous".to_owned()
    } else {
        user_name
    };
    let cursor_x = if body.cursor_x.is_finite() { body.cursor_x } else { 0.0 };
    let cursor_y = if body.cursor_y.is_finite() { body.cursor_y } else { 0.0 };

    let now = laravel::now().timestamp();
    let existing = if let Some(u) = &user {
        UserPresence::first_where(
            UserPresence::session_id.eq(session_id) & UserPresence::user_id.eq(u.id),
        )
        .await?
    } else if let Some(gid) = body.guest_id.as_deref().filter(|g| !g.is_empty()) {
        UserPresence::first_where(
            UserPresence::session_id.eq(session_id) & UserPresence::guest_id.eq(gid),
        )
        .await?
    } else {
        return Ok(Json(json!(null)));
    };

    let (presence_id, leave_token) = if let Some(mut row) = existing {
        let same_state = (row.cursor_x - cursor_x).abs() < 0.01
            && (row.cursor_y - cursor_y).abs() < 0.01
            && row.is_drawing == body.is_drawing
            && row.current_tool == body.current_tool
            && row.user_name == user_name
            && row.user_color == body.user_color;
        let fresh = (now.as_millisecond() - row.last_seen.as_millisecond()) < 5_000;

        if !(same_state && fresh) {
            update!(row {
                user_color: body.user_color,
                user_name,
                cursor_x,
                cursor_y,
                is_drawing: body.is_drawing,
                current_tool: body.current_tool,
                last_seen: now,
            })
            .await?;
            broadcast_session_update(session_id, "presence", json!({ "presence": row.to_dto() }))
                .await;
        }
        (row.id, row.leave_token)
    } else {
        let leave_token = generate_secret_hex(24);
        let row = create!(UserPresence {
            session_id,
            user_id: user.as_ref().map(|u| u.id),
            guest_id: if user.is_some() { None } else { body.guest_id },
            user_color: body.user_color,
            user_name,
            cursor_x,
            cursor_y,
            is_drawing: body.is_drawing,
            current_tool: body.current_tool,
            last_seen: now,
            leave_token: leave_token.clone(),
        })
        .await?;
        broadcast_session_update(session_id, "presence", json!({ "presence": row.to_dto() }))
            .await;
        (row.id, leave_token)
    };

    Ok(Json(json!({
        "presenceId": presence_id.to_string(),
        "leaveToken": leave_token,
    })))
}

pub async fn leave(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: LeavePresenceBody = parse_json_or_default(&request);
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);
    let user = auth.user().await?;

    let mut removed = 0_u64;
    if let Some(u) = &user {
        removed += UserPresence::query()
            .filter(UserPresence::session_id.eq(session_id) & UserPresence::user_id.eq(u.id))
            .delete()
            .await?;
        removed += LiveStroke::query()
            .filter(LiveStroke::session_id.eq(session_id) & LiveStroke::user_id.eq(u.id))
            .delete()
            .await?;
    } else if let Some(gid) = body.guest_id.as_deref().filter(|g| !g.is_empty()) {
        let Some(session) = PaintingSession::find(session_id).await? else {
            return Ok(Json(json!(null)));
        };
        let access = get_session_access(
            &session,
            None,
            guest_key.as_deref(),
            edit_key.as_deref(),
        );
        if !access.can_edit {
            return Err(laravel::abort(403));
        }
        removed += UserPresence::query()
            .filter(UserPresence::session_id.eq(session_id) & UserPresence::guest_id.eq(gid))
            .delete()
            .await?;
        removed += LiveStroke::query()
            .filter(LiveStroke::session_id.eq(session_id) & LiveStroke::guest_id.eq(gid))
            .delete()
            .await?;
    }

    if removed > 0 {
        broadcast_session_update(session_id, "presence", json!({})).await;
    }
    Ok(Json(json!(null)))
}

/// Best-effort `navigator.sendBeacon` leave endpoint (`POST /api/presence/leave`).
/// Always returns 200; deletes presence + matching live stroke only when
/// `leaveToken` matches the presence row's stored secret.
pub async fn beacon_leave(request: Request) -> Response {
    let ok = Response::new(()).with_status(StatusCode::OK);
    let Some(raw_bytes) = request.content() else {
        return ok;
    };
    if raw_bytes.len() > 2048 {
        return ok;
    }

    let Ok(body) = serde_json::from_slice::<BeaconLeaveBody>(raw_bytes) else {
        return ok;
    };
    let (Ok(session_id), Ok(presence_id)) = (
        body.session_id.parse::<Uuid>(),
        body.presence_id.parse::<Uuid>(),
    ) else {
        return ok;
    };

    if let Ok(Some(row)) = UserPresence::find(presence_id).await
        && row.session_id == session_id
        && keys_match(&row.leave_token, &body.leave_token)
    {
        let user_id = row.user_id;
        let guest_id = row.guest_id.clone();
        let _ = row.delete().await;

        if let Some(uid) = user_id {
            let _ = LiveStroke::query()
                .filter(LiveStroke::session_id.eq(session_id) & LiveStroke::user_id.eq(uid))
                .delete()
                .await;
        } else if let Some(gid) = guest_id {
            let _ = LiveStroke::query()
                .filter(LiveStroke::session_id.eq(session_id) & LiveStroke::guest_id.eq(gid))
                .delete()
                .await;
        }

        broadcast_session_update(session_id, "presence", json!({})).await;
    }

    ok
}
