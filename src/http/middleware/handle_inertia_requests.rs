use laravel::inertia::{self, Props, props};
use laravel::prelude::*;
use serde_json::json;

use crate::config::services::AppRuntimeConfig;
use crate::models::User;

pub struct HandleInertiaRequests;

impl inertia::Middleware for HandleInertiaRequests {
    async fn share(&self, request: &Request) -> laravel::Result<Props> {
        let user: Option<User> = request.user().await?;
        let user_dto = user.map(|u| u.to_client_dto());
        let runtime = laravel::config().section::<AppRuntimeConfig>().clone();

        Ok(props! {
            name => laravel::config().app.name.clone(),
            status => request.session().ok().and_then(|session| session.get::<String>("status")),
            auth => json!({
                "user": user_dto,
                "authDisabled": runtime.auth_disabled,
            }),
            runtime => json!({
                "reverbKey": runtime.reverb_app_key,
                "reverbHost": runtime.reverb_host,
                "reverbPort": runtime.reverb_port,
                "reverbScheme": runtime.reverb_scheme,
                "posthogKey": runtime.posthog_key,
                "posthogHost": runtime.posthog_host,
                "hideAdminPanel": runtime.hide_admin_panel,
            }),
        })
    }

    fn error_page(&self) -> Option<&str> {
        Some("Error")
    }
}
