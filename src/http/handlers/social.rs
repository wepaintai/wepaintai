use laravel::auth::Auth;
use laravel::auth::social::{self, Provider};
use laravel::model::update;
use laravel::prelude::*;
use serde_json::{Value, json};

use crate::actions::tokens::create_user_with_welcome_tokens;
use crate::http::handlers::painting;
use crate::models::User;

#[laravel::query]
pub struct RedirectQuery {
    pub redirect: Option<String>,
}

pub async fn redirect(
    Params(provider): Params<Provider>,
    Query(query): Query<RedirectQuery>,
    request: Request,
) -> laravel::Result<Redirect> {
    if let Ok(session) = request.session() {
        if let Some(target) = query.redirect.as_deref().and_then(sanitize_local_redirect) {
            session.put("auth_intended_redirect", target);
        } else {
            session.forget("auth_intended_redirect");
        }
    }

    social::redirect(provider)
}

pub async fn callback(
    Params(provider): Params<Provider>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Redirect> {
    let intended = request
        .session()
        .ok()
        .and_then(|session| session.pull::<String>("auth_intended_redirect"))
        .and_then(|path| sanitize_local_redirect(&path));

    let login_error_redirect = |code: &str| {
        if let Some(ref target) = intended {
            let encoded = encode_query_component(target);
            Redirect::to(format!("/login?error={code}&redirect={encoded}"))
        } else {
            Redirect::to(format!("/login?error={code}"))
        }
    };

    let profile = match social::user(provider).await {
        Ok(profile) => profile,
        Err(social::Error::Denied) => {
            return Ok(login_error_redirect("access_denied"));
        }
        Err(_) => {
            return Ok(login_error_redirect("oauth_failed"));
        }
    };

    let Some(user) = find_or_create_user(&profile).await? else {
        return Ok(
            redirect!(painting::show_login)
                .with("status", "We couldn't confirm your email address."),
        );
    };

    auth.login(&user).remember(true).await?;

    let target = intended.unwrap_or_else(|| "/".to_owned());

    Ok(Redirect::to(target))
}

pub async fn logout(auth: Auth<User>) -> laravel::Result<Json<Value>> {
    auth.logout().await?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn me(auth: Auth<User>) -> laravel::Result<Json<Value>> {
    let user = auth.user().await?.map(|u| u.to_client_dto());
    Ok(Json(json!({ "user": user })))
}

async fn find_or_create_user(profile: &social::User) -> laravel::Result<Option<User>> {
    let linked = User::first_where(
        User::provider.eq(&profile.provider) & User::provider_id.eq(&profile.id),
    )
    .await?;

    if let Some(mut user) = linked {
        if let Some(name) = profile.name.as_deref()
            && !name.is_empty()
            && user.name != name
        {
            update!(user { name }).await?;
        }
        return Ok(Some(user));
    }

    let Some(raw_email) = profile.verified_email() else {
        return Ok(None);
    };
    let email = raw_email.trim().to_ascii_lowercase();

    if let Some(mut user) = User::first_where(User::email.eq(&email)).await? {
        if user.email_verified_at.is_none() {
            update!(user {
                password: None::<laravel::hash::PasswordHash>,
                email_verified_at: Some(laravel::now()),
            })
            .await?;
        }

        if user.provider.is_none() {
            update!(user {
                provider: Some(profile.provider.clone()),
                provider_id: Some(profile.id.clone()),
            })
            .await?;
        }

        return Ok(Some(user));
    }

    let name = profile.name.as_deref().unwrap_or(&email);
    let user = create_user_with_welcome_tokens(
        name,
        &email,
        Some(&profile.provider),
        Some(&profile.id),
    )
    .await?;

    Ok(Some(user))
}

fn sanitize_local_redirect(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if !trimmed.starts_with('/')
        || trimmed.starts_with("//")
        || trimmed.starts_with("/\\")
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }
    Some(trimmed.to_owned())
}

fn encode_query_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}
