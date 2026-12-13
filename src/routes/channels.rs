use laravel::auth::Auth;
use laravel::broadcast::Channels;
use laravel::prelude::*;
use laravel::str::Uuid;

use crate::actions::session_access::get_session_access;
use crate::http::handlers::extract_keys_from_request;
use crate::models::{PaintingSession, User};

pub fn routes(channel: &mut Channels) {
    channel.private("sessions.{session_id}", authorize_session_channel);
}

async fn authorize_session_channel(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<bool> {
    let Some(session) = PaintingSession::find(session_id).await? else {
        return Ok(false);
    };
    let user = auth.user().await?;
    let (guest_key, edit_key) = extract_keys_from_request(&request);
    let access = get_session_access(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
    );
    Ok(access.can_read)
}
