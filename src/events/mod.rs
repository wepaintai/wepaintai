use laravel::broadcast;
use laravel::str::Uuid;
use serde_json::{Value, json};

/// Publish a payload-safe realtime invalidation signal to subscribers on a
/// painting session channel without leaking sensitive DTOs (strokes, layers,
/// image URLs, SDP/ICE) to clients whose access may have just been revoked.
pub async fn broadcast_session_update(session_id: Uuid, kind: &str, payload: Value) {
    // Only forward strictly non-sensitive routing hints; clients always refetch
    // actual state through authorized HTTP endpoints.
    let mut safe_meta = serde_json::Map::new();
    if let Some(obj) = payload.as_object() {
        for key in ["toPeerId", "editLinkRotated", "editLinkRevoked"] {
            if let Some(val) = obj.get(key) {
                safe_meta.insert(key.to_owned(), val.clone());
            }
        }
    }

    let body = json!({
        "sessionId": session_id.to_string(),
        "kind": kind,
        "data": Value::Object(safe_meta),
    });

    if let Err(error) = broadcast::private(format!("sessions.{session_id}"))
        .send_now("session.updated", body)
        .to_others()
        .await
    {
        tracing::debug!(%session_id, kind, %error, "Broadcast delivery skipped");
    }
}
