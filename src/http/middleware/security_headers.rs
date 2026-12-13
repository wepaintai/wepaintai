use laravel::http::{Next, StatusCode, middleware};
use laravel::prelude::*;

use crate::config::services::AppRuntimeConfig;

#[middleware]
pub async fn security_and_canonical_host(request: Request, next: Next) -> Response {
    let raw_host = request
        .header("x-forwarded-host")
        .or_else(|| request.header("host"))
        .unwrap_or("");
    let host = raw_host
        .split(',')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let bare_host = host.split(':').next().unwrap_or("");

    let is_https = request
        .header("x-forwarded-proto")
        .is_some_and(|p| p.eq_ignore_ascii_case("https"))
        || laravel::config().app.url.starts_with("https://");

    if bare_host == "wepaint.ai" || bare_host == "www.wepaint.ai" {
        let canonical = laravel::config()
            .section::<AppRuntimeConfig>()
            .canonical_app_host
            .clone();
        let path_and_query = request
            .uri()
            .path_and_query()
            .map(|pq| pq.as_str())
            .unwrap_or("/");
        let target = format!("https://{canonical}{path_and_query}");

        return attach_security_headers(
            Response::new(())
                .with_status(StatusCode::PERMANENT_REDIRECT)
                .with_header("location", target),
            true,
        );
    }

    let response = next.run(request).await;
    attach_security_headers(response, is_https)
}

fn build_csp() -> String {
    let config = laravel::config();
    let runtime = config.section::<AppRuntimeConfig>();
    let mut connect_extra = String::new();
    if !runtime.reverb_host.trim().is_empty() {
        let ws_scheme = if runtime.reverb_scheme == "https" {
            "wss"
        } else {
            "ws"
        };
        let host = runtime.reverb_host.trim();
        let port = runtime.reverb_port;
        connect_extra.push_str(&format!(" {ws_scheme}://{host}:{port}"));
        if host == "localhost" {
            connect_extra.push_str(&format!(" {ws_scheme}://127.0.0.1:{port}"));
        } else if host == "127.0.0.1" {
            connect_extra.push_str(&format!(" {ws_scheme}://localhost:{port}"));
        }
    }

    format!(
        "default-src 'self'; \
         script-src 'self' 'unsafe-inline' https://us.i.posthog.com https://us-assets.i.posthog.com; \
         style-src 'self' 'unsafe-inline'; \
         img-src 'self' data: blob: https:; \
         font-src 'self' data: https:; \
         connect-src 'self' https: wss: data: blob:{connect_extra}; \
         media-src 'self' data: blob: https:; \
         worker-src 'self' blob:; \
         frame-ancestors 'none'; \
         base-uri 'self'; \
         object-src 'none'; \
         form-action 'self'"
    )
}

fn attach_security_headers(response: Response, include_hsts: bool) -> Response {
    let response = if include_hsts {
        response.with_header(
            "strict-transport-security",
            "max-age=31536000; includeSubDomains",
        )
    } else {
        response
    };

    response
        .with_header("content-security-policy", build_csp())
        .with_header("x-content-type-options", "nosniff")
        .with_header("x-frame-options", "DENY")
        .with_header("referrer-policy", "strict-origin-when-cross-origin")
        .with_header(
            "permissions-policy",
            "camera=(), microphone=(), geolocation=(), payment=()",
        )
}
