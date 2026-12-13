use app::models::User;
use laravel::auth::social::{self, Provider};
use laravel::testing::prelude::*;

#[laravel::test]
async fn home_and_login_pages_render_inertia_and_security_headers(app: Application) {
    let home = app.get("/").await;
    home.assert_ok()
        .assert_header("x-frame-options", "DENY")
        .assert_header("x-content-type-options", "nosniff")
        .assert_header("referrer-policy", "strict-origin-when-cross-origin")
        .assert_header_present("content-security-policy")
        .assert_inertia()
        .component("Painting");

    app.get("/login")
        .await
        .assert_ok()
        .assert_inertia()
        .component("Login");

    app.get("/sign-up?redirect=%2F%3Fsession%3Dabc")
        .await
        .assert_redirect_to("/login?redirect=%2F%3Fsession%3Dabc");
}

#[laravel::test]
async fn canonical_apex_host_redirects_to_app_host(app: Application) {
    app.get("/?session=abc&foo=bar")
        .header("host", "wepaint.ai")
        .await
        .assert_status(308)
        .assert_header("location", "https://app.wepaint.ai/?session=abc&foo=bar");

    // Untrusted x-forwarded-host is stripped by Laravel Rust's proxy guard and must not spoof redirects
    app.get("/?session=proxy123")
        .header("x-forwarded-host", "wepaint.ai")
        .await
        .assert_ok();

    app.get("/login")
        .header("host", "www.wepaint.ai")
        .await
        .assert_status(308)
        .assert_header("location", "https://app.wepaint.ai/login");
}

#[laravel::test]
async fn google_social_login_creates_user_with_welcome_tokens_and_logs_out(
    app: Application,
) -> laravel::Result<()> {
    let social = social::fake().with(
        Provider::GOOGLE,
        social::User::fake("google-user-1")
            .name("Alice Painter")
            .verified_email("alice@wepaint.test"),
    );

    app.get("/auth/google/redirect").await.assert_redirect();
    social.assert_redirected(Provider::GOOGLE);

    let callback = app.get("/auth/google/callback").await;
    callback.assert_redirect_to("/");

    app.assert_database_has(
        "users",
        json!({
            "email": "alice@wepaint.test",
            "provider_id": "google-user-1",
            "tokens": 10,
        }),
    )
    .await;

    let user = User::first_where(User::email.eq("alice@wepaint.test"))
        .await?
        .expect("user should exist");

    app.assert_database_has(
        "token_transactions",
        json!({
            "user_id": user.id,
            "amount": 10,
            "tx_type": "initial",
        }),
    )
    .await;

    app.get("/app/auth/me")
        .with_cookies_from(&callback)
        .await
        .assert_ok()
        .assert_json_path("user.email", "alice@wepaint.test")
        .assert_json_path("user.tokens", 10);

    let logout = app
        .post("/logout")
        .with_cookies_from(&callback)
        .await;
    logout.assert_ok();

    app.get("/app/auth/me")
        .with_cookies_from(&logout)
        .await
        .assert_ok()
        .assert_json(json!({ "user": null }));

    Ok(())
}

#[laravel::test]
async fn cancelled_google_login_redirects_to_login_with_error(app: Application) {
    let _social = social::fake().denied(Provider::GOOGLE);

    app.get("/auth/google/callback")
        .await
        .assert_redirect_to("/login?error=access_denied");
}

#[laravel::test]
async fn health_endpoints_return_ok(app: Application) {
    app.get("/api/health")
        .await
        .assert_ok()
        .assert_see("OK");
}
