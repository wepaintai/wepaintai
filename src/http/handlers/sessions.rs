use laravel::auth::Auth;
use laravel::db::Json as DbJson;
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::session_access::{
    assert_can_modify_session, evict_collaborators, generate_distinct_edit_key, get_session_access,
    keys_match,
};
use crate::actions::storage_lifecycle::SOFT_DELETE_GRACE_DAYS;
use crate::actions::tokens::MAX_PROMPT_LENGTH;
use crate::events::broadcast_session_update;
use crate::http::handlers::{extract_keys_from_request, parse_json, parse_json_or_default};
use crate::models::{PaintLayer, PaintingSession, User};

const MAX_THUMBNAIL_BYTES: usize = 200 * 1024;
const MAX_SESSION_PROMPTS: usize = 50;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionBody {
    pub name: Option<String>,
    pub canvas_width: Option<i32>,
    pub canvas_height: Option<i32>,
    pub is_public: Option<bool>,
    pub guest_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateNameBody {
    pub name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateThumbnailBody {
    pub thumbnail_url: String,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddPromptBody {
    pub prompt: String,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimGuestBody {
    pub guest_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetVisibilityBody {
    pub is_public: bool,
    pub guest_key: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuestKeyBody {
    pub guest_key: Option<String>,
    pub guest_id: Option<String>,
}

pub async fn store(auth: Auth<User>, request: Request) -> laravel::Result<Json<Value>> {
    let body: CreateSessionBody = parse_json(&request)?;
    let user = auth.user().await?;
    let user_id = user.as_ref().map(|u| u.id);

    let canvas_width = body.canvas_width.unwrap_or(1024).clamp(64, 8192);
    let canvas_height = body.canvas_height.unwrap_or(1024).clamp(64, 8192);
    let name = body
        .name
        .map(|n| n.trim().chars().take(120).collect::<String>())
        .filter(|n| !n.is_empty());
    let guest_owner_key = if user_id.is_some() {
        None
    } else {
        body.guest_key
            .map(|k| k.trim().to_owned())
            .filter(|k| !k.is_empty())
    };

    let session = create!(PaintingSession {
        name,
        created_by: user_id,
        guest_owner_key,
        is_public: body.is_public.unwrap_or(false),
        canvas_width,
        canvas_height,
        stroke_counter: 0_i64,
        paint_layer_order: 0_i32,
        paint_layer_visible: true,
        last_modified: Some(laravel::now().timestamp().as_millisecond()),
    })
    .await?;

    create!(PaintLayer {
        session_id: session.id,
        name: "Layer 1",
        layer_order: 0_i32,
        visible: true,
        opacity: 1.0_f64,
        created_by: user_id,
    })
    .await?;

    Ok(Json(json!({
        "sessionId": session.id.to_string(),
        "session": session.to_sanitized_dto(),
    })))
}

pub async fn show(
    Params(raw_id): Params<String>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let Ok(session_id) = raw_id.parse::<Uuid>() else {
        return Ok(Json(json!({ "status": "not_found" })));
    };

    let Some(session) = PaintingSession::find(session_id).await? else {
        return Ok(Json(json!({ "status": "not_found" })));
    };

    if session.deleted_at.is_some() {
        return Ok(Json(json!({ "status": "not_found" })));
    }

    let user = auth.user().await?;
    let (guest_key, edit_key) = extract_keys_from_request(&request);
    let access = get_session_access(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
    );

    if !access.can_read {
        return Ok(Json(json!({ "status": "unauthorized" })));
    }

    Ok(Json(json!({
        "status": "ok",
        "session": session.to_sanitized_dto(),
        "canEdit": access.can_edit,
        "isOwner": access.is_owner,
    })))
}

pub async fn index(auth: Auth<User>) -> laravel::Result<Json<Value>> {
    let Some(user) = auth.user().await? else {
        return Ok(Json(json!([])));
    };

    let mut sessions = PaintingSession::query()
        .filter(
            PaintingSession::created_by.eq(user.id) & PaintingSession::deleted_at.is_null(),
        )
        .get()
        .await?;

    sessions.sort_by(|a, b| {
        let a_ts = a.last_modified.unwrap_or_else(|| a.created_at.as_millisecond());
        let b_ts = b.last_modified.unwrap_or_else(|| b.created_at.as_millisecond());
        b_ts.cmp(&a_ts)
    });

    let dtos: Vec<_> = sessions.iter().map(PaintingSession::to_sanitized_dto).collect();
    Ok(Json(json!(dtos)))
}

pub async fn recent() -> laravel::Result<Json<Value>> {
    let sessions = PaintingSession::query()
        .filter(
            PaintingSession::is_public.eq(true) & PaintingSession::deleted_at.is_null(),
        )
        .order_by(PaintingSession::created_at.desc())
        .limit(20)
        .get()
        .await?;

    let dtos: Vec<_> = sessions.iter().map(PaintingSession::to_sanitized_dto).collect();
    Ok(Json(json!(dtos)))
}

pub async fn update_name(
    Params(session_id): Params<Uuid>,
    Authenticated(user): Authenticated<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let body: UpdateNameBody = parse_json(&request)?;
    let mut session = PaintingSession::find(session_id).await?.or_abort(404)?;

    if session.deleted_at.is_some() {
        return Err(laravel::abort(404));
    }
    if session.created_by != Some(user.id) {
        return Err(laravel::abort(403));
    }

    let name = body.name.trim().chars().take(120).collect::<String>();
    update!(session {
        name: Some(name),
        last_modified: Some(laravel::now().timestamp().as_millisecond()),
    })
    .await?;

    broadcast_session_update(session_id, "session", json!({})).await;
    Ok(Json(json!({ "ok": true })))
}

pub async fn destroy(
    Params(session_id): Params<Uuid>,
    Authenticated(user): Authenticated<User>,
) -> laravel::Result<Json<Value>> {
    let mut session = PaintingSession::find(session_id).await?.or_abort(404)?;

    if session.deleted_at.is_some() {
        return Err(laravel::abort(404));
    }
    if session.created_by != Some(user.id) {
        return Err(laravel::abort(403));
    }

    update!(session {
        deleted_at: Some(laravel::now()),
    })
    .await?;

    evict_collaborators(&session, None).await?;
    broadcast_session_update(session_id, "session", json!({ "deleted": true })).await;

    Ok(Json(json!({ "ok": true })))
}

pub async fn restore(
    Params(session_id): Params<Uuid>,
    Authenticated(user): Authenticated<User>,
) -> laravel::Result<Json<Value>> {
    let Some(mut session) = PaintingSession::find(session_id).await? else {
        return Ok(Json(json!({ "status": "not_found" })));
    };

    if session.created_by != Some(user.id) {
        return Ok(Json(json!({ "status": "not_found" })));
    }

    let Some(deleted_at) = session.deleted_at else {
        return Ok(Json(json!({ "status": "restored" })));
    };

    let grace_cutoff = (laravel::now() - SOFT_DELETE_GRACE_DAYS.days()).timestamp();
    if session.purge_started_at.is_some() || deleted_at < grace_cutoff {
        return Ok(Json(json!({ "status": "expired" })));
    }

    update!(session {
        deleted_at: None::<laravel::time::Timestamp>,
        edit_key: None::<String>,
        last_modified: Some(laravel::now().timestamp().as_millisecond()),
    })
    .await?;

    Ok(Json(json!({ "status": "restored" })))
}

pub async fn update_thumbnail(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: UpdateThumbnailBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    let mut session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
        false,
    )?;

    if body.thumbnail_url.len() > MAX_THUMBNAIL_BYTES || !is_valid_thumbnail_url(&body.thumbnail_url)
    {
        return Err(laravel::abort(422));
    }

    update!(session {
        thumbnail_url: Some(body.thumbnail_url),
        last_modified: Some(laravel::now().timestamp().as_millisecond()),
    })
    .await?;

    Ok(Json(json!({ "ok": true })))
}

pub async fn add_ai_prompt(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: AddPromptBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    let prompt = body.prompt.trim().to_owned();
    if prompt.is_empty() || prompt.chars().count() > MAX_PROMPT_LENGTH {
        return Err(laravel::abort(422));
    }

    let mut session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
        false,
    )?;

    let mut prompts = session
        .ai_prompts
        .as_ref()
        .map(|p| p.0.clone())
        .unwrap_or_default();
    prompts.retain(|existing| existing != &prompt);
    prompts.insert(0, prompt);
    if prompts.len() > MAX_SESSION_PROMPTS {
        prompts.truncate(MAX_SESSION_PROMPTS);
    }

    update!(session {
        ai_prompts: Some(DbJson(prompts)),
        last_modified: Some(laravel::now().timestamp().as_millisecond()),
    })
    .await?;

    broadcast_session_update(session_id, "prompts", json!({})).await;
    Ok(Json(json!({ "ok": true })))
}

pub async fn get_ai_prompts(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let Some(session) = PaintingSession::find(session_id).await? else {
        return Ok(Json(json!([])));
    };
    let user = auth.user().await?;
    let (guest_key, edit_key) = extract_keys_from_request(&request);
    let access = get_session_access(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
    );
    if !access.can_read {
        return Ok(Json(json!([])));
    }

    let prompts = session
        .ai_prompts
        .map(|p| p.0)
        .unwrap_or_default();
    Ok(Json(json!(prompts)))
}

pub async fn claim_guest_session(
    Params(session_id): Params<Uuid>,
    Authenticated(user): Authenticated<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, _) = extract_keys_from_request(&request);
    let body: ClaimGuestBody = parse_json_or_default(&request);
    let guest_key = body.guest_key.or(hdr_guest);

    let Some(mut session) = PaintingSession::find(session_id).await? else {
        return Ok(Json(json!({ "status": "invalid" })));
    };
    if session.deleted_at.is_some() {
        return Ok(Json(json!({ "status": "invalid" })));
    }
    if session.created_by == Some(user.id) {
        return Ok(Json(json!({ "status": "already_owned" })));
    }
    if session.created_by.is_some() {
        return Ok(Json(json!({ "status": "invalid" })));
    }

    let valid_key = match (session.guest_owner_key.as_deref(), guest_key.as_deref()) {
        (Some(expected), Some(provided)) => keys_match(expected, provided),
        _ => false,
    };
    if !valid_key {
        return Ok(Json(json!({ "status": "invalid" })));
    }

    update!(session {
        created_by: Some(user.id),
        guest_owner_key: None::<String>,
        last_modified: Some(laravel::now().timestamp().as_millisecond()),
    })
    .await?;

    broadcast_session_update(session_id, "session", json!({})).await;
    Ok(Json(json!({ "status": "claimed" })))
}

pub async fn set_visibility(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, _) = extract_keys_from_request(&request);
    let body: SetVisibilityBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);

    let mut session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(&session, user.as_ref(), guest_key.as_deref(), None, true)?;

    update!(session {
        is_public: body.is_public,
        last_modified: Some(laravel::now().timestamp().as_millisecond()),
    })
    .await?;

    broadcast_session_update(session_id, "session", json!({})).await;
    Ok(Json(json!({ "ok": true, "isPublic": body.is_public })))
}

pub async fn get_edit_key(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let Some(session) = PaintingSession::find(session_id).await? else {
        return Ok(Json(json!({ "editKey": null })));
    };
    let user = auth.user().await?;
    let (guest_key, _) = extract_keys_from_request(&request);
    let access = get_session_access(&session, user.as_ref(), guest_key.as_deref(), None);

    if !access.is_owner {
        return Ok(Json(json!({ "editKey": null })));
    }

    Ok(Json(json!({ "editKey": session.edit_key })))
}

pub async fn enable_edit_link(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, _) = extract_keys_from_request(&request);
    let body: GuestKeyBody = parse_json_or_default(&request);
    let guest_key = body.guest_key.or(hdr_guest);

    let mut session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(&session, user.as_ref(), guest_key.as_deref(), None, true)?;

    if let Some(existing) = session.edit_key.clone() {
        return Ok(Json(json!({ "editKey": existing })));
    }

    let new_key = generate_distinct_edit_key(&[session.guest_owner_key.as_deref()]);
    update!(session {
        edit_key: Some(new_key.clone()),
        last_modified: Some(laravel::now().timestamp().as_millisecond()),
    })
    .await?;

    broadcast_session_update(session_id, "session", json!({})).await;
    Ok(Json(json!({ "editKey": new_key })))
}

pub async fn rotate_edit_link(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, _) = extract_keys_from_request(&request);
    let hdr_guest_id = request
        .header("x-guest-id")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let body: GuestKeyBody = parse_json_or_default(&request);
    let guest_key = body.guest_key.or(hdr_guest);
    let guest_id = body.guest_id.or(hdr_guest_id);

    let mut session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(&session, user.as_ref(), guest_key.as_deref(), None, true)?;

    let new_key = generate_distinct_edit_key(&[
        session.guest_owner_key.as_deref(),
        session.edit_key.as_deref(),
    ]);
    update!(session {
        edit_key: Some(new_key.clone()),
        last_modified: Some(laravel::now().timestamp().as_millisecond()),
    })
    .await?;

    evict_collaborators(&session, guest_id.as_deref()).await?;
    broadcast_session_update(session_id, "session", json!({ "editLinkRotated": true })).await;
    broadcast_session_update(session_id, "presence", json!({})).await;

    Ok(Json(json!({ "editKey": new_key })))
}

pub async fn revoke_edit_link(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, _) = extract_keys_from_request(&request);
    let hdr_guest_id = request
        .header("x-guest-id")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let body: GuestKeyBody = parse_json_or_default(&request);
    let guest_key = body.guest_key.or(hdr_guest);
    let guest_id = body.guest_id.or(hdr_guest_id);

    let mut session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(&session, user.as_ref(), guest_key.as_deref(), None, true)?;

    update!(session {
        edit_key: None::<String>,
        last_modified: Some(laravel::now().timestamp().as_millisecond()),
    })
    .await?;

    evict_collaborators(&session, guest_id.as_deref()).await?;
    broadcast_session_update(session_id, "session", json!({ "editLinkRevoked": true })).await;
    broadcast_session_update(session_id, "presence", json!({})).await;

    Ok(Json(json!({ "editKey": null })))
}

fn is_valid_thumbnail_url(url: &str) -> bool {
    if url.starts_with("/storage/")
        && !url.contains("..")
        && !url.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return true;
    }
    let valid_prefix = url.starts_with("data:image/png;base64,")
        || url.starts_with("data:image/jpeg;base64,")
        || url.starts_with("data:image/webp;base64,");
    if !valid_prefix {
        return false;
    }
    url.split_once(',')
        .map(|(_, data)| {
            !data.is_empty()
                && data
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
        })
        .unwrap_or(false)
}
