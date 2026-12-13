use laravel::auth::Auth;
use laravel::model::create;
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::session_access::assert_can_modify_session;
use crate::events::broadcast_session_update;
use crate::http::handlers::{extract_keys_from_request, parse_json, query_param_any};
use crate::models::{PaintingSession, User, UserPresence, WebrtcSignal};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinP2pBody {
    pub peer_id: String,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendSignalBody {
    pub from_peer_id: String,
    pub to_peer_id: String,
    #[serde(rename = "type")]
    pub signal_type: String,
    pub data: Value,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteSignalsBody {
    pub signal_ids: Vec<Uuid>,
    pub peer_id: String,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

async fn verify_peer_identity(
    session_id: Uuid,
    user: Option<&User>,
    peer_id: &str,
) -> laravel::Result<()> {
    if let Some(u) = user {
        if peer_id != u.id.to_string() {
            return Err(laravel::abort(403));
        }
        return Ok(());
    }

    let Ok(presence_uuid) = peer_id.parse::<Uuid>() else {
        return Err(laravel::abort(403));
    };
    let is_guest_presence = UserPresence::query()
        .filter(
            UserPresence::id.eq(presence_uuid)
                & UserPresence::session_id.eq(session_id)
                & UserPresence::user_id.is_null(),
        )
        .exists()
        .await?;
    if !is_guest_presence {
        return Err(laravel::abort(403));
    }
    Ok(())
}

pub async fn join(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: JoinP2pBody = parse_json(&request)?;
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
    verify_peer_identity(session_id, user.as_ref(), &body.peer_id).await?;

    let cutoff = laravel::now() - 30.seconds();
    let active = UserPresence::query()
        .filter(
            UserPresence::session_id.eq(session_id) & UserPresence::last_seen.gt(cutoff),
        )
        .get()
        .await?;

    let peers: Vec<String> = active
        .into_iter()
        .map(|p| {
            p.user_id
                .map(|id| id.to_string())
                .unwrap_or_else(|| p.id.to_string())
        })
        .filter(|id| id != &body.peer_id)
        .collect();

    let mode = if peers.len() >= 4 { "sfu" } else { "mesh" };

    Ok(Json(json!({
        "peers": peers,
        "mode": mode,
    })))
}

pub async fn signals(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(
        &session,
        user.as_ref(),
        hdr_guest.as_deref(),
        hdr_edit.as_deref(),
        false,
    )?;

    let peer_id = query_param_any(&request, &["peerId", "peer_id"]);

    let Some(peer_id) = peer_id else {
        return Ok(Json(json!([])));
    };
    verify_peer_identity(session_id, user.as_ref(), &peer_id).await?;

    let rows = WebrtcSignal::query()
        .filter(
            WebrtcSignal::session_id.eq(session_id) & WebrtcSignal::to_peer_id.eq(&peer_id),
        )
        .order_by(WebrtcSignal::timestamp.asc())
        .get()
        .await?;

    let dtos: Vec<_> = rows.iter().map(WebrtcSignal::to_dto).collect();
    Ok(Json(json!(dtos)))
}

pub async fn send_signal(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: SendSignalBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    if !matches!(
        body.signal_type.as_str(),
        "offer" | "answer" | "ice-candidate"
    ) {
        return Err(laravel::abort(422));
    }

    let session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
        false,
    )?;
    verify_peer_identity(session_id, user.as_ref(), &body.from_peer_id).await?;

    let signal = create!(WebrtcSignal {
        session_id,
        from_peer_id: body.from_peer_id,
        to_peer_id: body.to_peer_id.clone(),
        signal_type: body.signal_type,
        data: body.data,
        timestamp: laravel::now(),
    })
    .await?;

    broadcast_session_update(
        session_id,
        "webrtc",
        json!({ "toPeerId": body.to_peer_id, "signal": signal.to_dto() }),
    )
    .await;

    Ok(Json(json!(null)))
}

pub async fn delete_signals(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: DeleteSignalsBody = parse_json(&request)?;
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
    verify_peer_identity(session_id, user.as_ref(), &body.peer_id).await?;

    for id in body.signal_ids {
        WebrtcSignal::query()
            .filter(
                WebrtcSignal::id.eq(id)
                    & WebrtcSignal::session_id.eq(session_id)
                    & WebrtcSignal::to_peer_id.eq(&body.peer_id),
            )
            .delete()
            .await?;
    }

    Ok(Json(json!(null)))
}

pub async fn leave(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: JoinP2pBody = parse_json(&request)?;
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
    verify_peer_identity(session_id, user.as_ref(), &body.peer_id).await?;

    WebrtcSignal::query()
        .filter(
            WebrtcSignal::session_id.eq(session_id)
                & (WebrtcSignal::to_peer_id.eq(&body.peer_id)
                    | WebrtcSignal::from_peer_id.eq(&body.peer_id)),
        )
        .delete()
        .await?;

    Ok(Json(json!(null)))
}
