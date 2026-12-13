use rand::RngCore;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::models::{LiveStroke, PaintingSession, User, UserPresence, WebrtcSignal};

/// Constant-time comparison for secret capability tokens (guest owner keys,
/// edit keys, upload token hashes, presence leave tokens).
pub fn keys_match(expected: &str, provided: &str) -> bool {
    if expected.len() != provided.len() || expected.is_empty() {
        return false;
    }
    expected.as_bytes().ct_eq(provided.as_bytes()).into()
}

pub fn generate_secret_hex(num_bytes: usize) -> String {
    let mut bytes = vec![0_u8; num_bytes];
    rand::rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

pub fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn is_well_formed_upload_token(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn generate_distinct_edit_key(exclude: &[Option<&str>]) -> String {
    for _ in 0..5 {
        let candidate = generate_secret_hex(24);
        let collides = exclude
            .iter()
            .flatten()
            .any(|existing| keys_match(existing, &candidate));
        if !collides {
            return candidate;
        }
    }
    generate_secret_hex(24)
}

#[derive(Debug, Clone, Copy)]
pub struct SessionAccess {
    pub can_read: bool,
    pub can_edit: bool,
    pub is_owner: bool,
}

pub fn has_valid_edit_key(session: &PaintingSession, edit_key: Option<&str>) -> bool {
    match (session.edit_key.as_deref(), edit_key) {
        (Some(expected), Some(provided)) => keys_match(expected, provided),
        _ => false,
    }
}

/// Evaluate caller access level for a session:
/// - `is_owner`: signed-in creator OR guest owner with matching `guest_owner_key`
/// - `can_edit`: owner OR caller presenting a valid `edit_key` capability token
/// - `can_read`: `session.is_public` (read-only) OR `can_edit`
///
/// `session.is_public` NEVER grants write access.
pub fn get_session_access(
    session: &PaintingSession,
    user: Option<&User>,
    guest_key: Option<&str>,
    edit_key: Option<&str>,
) -> SessionAccess {
    if session.deleted_at.is_some() {
        return SessionAccess {
            can_read: false,
            can_edit: false,
            is_owner: false,
        };
    }

    let is_signed_in_owner = user.is_some_and(|u| session.created_by == Some(u.id));
    let is_guest_owner = match (session.guest_owner_key.as_deref(), guest_key) {
        (Some(expected), Some(provided)) => keys_match(expected, provided),
        _ => false,
    };
    let is_owner = is_signed_in_owner || is_guest_owner;
    let can_edit = is_owner || has_valid_edit_key(session, edit_key);
    let can_read = session.is_public || can_edit;

    SessionAccess {
        can_read,
        can_edit,
        is_owner,
    }
}

pub fn assert_can_modify_session(
    session: &PaintingSession,
    user: Option<&User>,
    guest_key: Option<&str>,
    edit_key: Option<&str>,
    owner_only: bool,
) -> laravel::Result<SessionAccess> {
    if session.deleted_at.is_some() {
        return Err(laravel::abort(404));
    }

    let access = get_session_access(session, user, guest_key, edit_key);
    let allowed = if owner_only {
        access.is_owner
    } else {
        access.can_edit
    };

    if !allowed {
        return Err(laravel::abort(403));
    }

    Ok(access)
}

/// Rotating or revoking the edit link evicts non-owner collaborators from
/// presence, live strokes, and WebRTC signals immediately.
///
/// When a guest owner rotates or revokes the edit link, `preserve_guest_id`
/// keeps the owner's own presence and live stroke rows intact.
pub async fn evict_collaborators(
    session: &PaintingSession,
    preserve_guest_id: Option<&str>,
) -> laravel::Result<()> {
    let preserve_guest_id = preserve_guest_id.map(str::trim).filter(|g| !g.is_empty());

    let presence_rows = UserPresence::query()
        .filter(UserPresence::session_id.eq(session.id))
        .get()
        .await?;
    for row in presence_rows {
        let is_signed_in_owner = session.created_by.is_some() && row.user_id == session.created_by;
        let is_guest_owner = session.created_by.is_none()
            && preserve_guest_id.is_some()
            && row.guest_id.as_deref() == preserve_guest_id;
        if !is_signed_in_owner && !is_guest_owner {
            row.delete().await?;
        }
    }

    let live_rows = LiveStroke::query()
        .filter(LiveStroke::session_id.eq(session.id))
        .get()
        .await?;
    for row in live_rows {
        let is_signed_in_owner = session.created_by.is_some() && row.user_id == session.created_by;
        let is_guest_owner = session.created_by.is_none()
            && preserve_guest_id.is_some()
            && row.guest_id.as_deref() == preserve_guest_id;
        if !is_signed_in_owner && !is_guest_owner {
            row.delete().await?;
        }
    }

    WebrtcSignal::query()
        .filter(WebrtcSignal::session_id.eq(session.id))
        .delete()
        .await?;

    Ok(())
}
