use app::models::User;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use hmac::{Hmac, Mac};
use laravel::http::client;
use laravel::storage;
use laravel::testing::prelude::*;
use sha2::Sha256;

const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

fn app_with_ai_and_polar() -> Application {
    app::testing::configure()
        .with_envs([
            ("GEMINI_API_KEY", "test-gemini-key"),
            ("REPLICATE_API_TOKEN", "test-replicate-token"),
            ("POLAR_API_KEY", "test-polar-token"),
            ("POLAR_WEBHOOK_SECRET", "whsec_dGVzdC1wb2xhci1zZWNyZXQ="),
            ("POLAR_PRODUCT_ID_50", "prod_50"),
            ("POLAR_PRODUCT_ID_125", "prod_125"),
            ("POLAR_API_BASE_URL", "https://api.polar.sh"),
        ])
        .create()
}

fn tiny_png_data_url() -> String {
    format!("data:image/png;base64,{}", STANDARD.encode(TINY_PNG))
}

fn sign_polar_webhook(secret_b64: &str, id: &str, ts: &str, body: &str) -> String {
    let key = STANDARD.decode(secret_b64).unwrap();
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).unwrap();
    mac.update(format!("{id}.{ts}.{body}").as_bytes());
    format!("v1,{}", STANDARD.encode(mac.finalize().into_bytes()))
}

#[laravel::test(app = app_with_ai_and_polar)]
async fn gemini_generation_debits_token_and_refunds_on_failure(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("public")?;
    let user = User::factory().with_tokens(3).create().await?;

    let session_id = app
        .post("/app/sessions")
        .acting_as(&user)
        .json(json!({ "name": "Gemini Art" }))
        .await
        .json()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    // 1. Successful Gemini generation debits 1 token (3 -> 2)
    let png_b64 = STANDARD.encode(TINY_PNG);
    let _http = client::fake().with(
        "generativelanguage.googleapis.com/*",
        client::sequence()
            .push(json!({
                "candidates": [{
                    "content": {
                        "parts": [{
                            "inlineData": {
                                "mimeType": "image/png",
                                "data": png_b64,
                            }
                        }]
                    }
                }]
            }))
            // 2. Second request fails with 500 -> should refund token (2 -> 1 -> 2)
            .push(client::response().status(500).body("upstream error")),
    );

    let ok_res = app
        .post(format!("/app/sessions/{session_id}/ai/generate/gemini"))
        .acting_as(&user)
        .json(json!({
            "prompt": "make it watercolor",
            "imageData": tiny_png_data_url(),
            "canvasWidth": 800.0,
            "canvasHeight": 600.0,
        }))
        .await;
    ok_res.assert_ok().assert_json_path("success", true);

    let reloaded = User::find_or_fail(user.id).await?;
    assert_eq!(reloaded.tokens, 2);
    assert_eq!(reloaded.lifetime_tokens_used, 1);

    let fail_res = app
        .post(format!("/app/sessions/{session_id}/ai/generate/gemini"))
        .acting_as(&user)
        .json(json!({
            "prompt": "retry watercolor",
            "imageData": tiny_png_data_url(),
        }))
        .await;
    fail_res.assert_ok().assert_json_path("success", false);

    // Refund restored balance back to 2
    let after_refund = User::find_or_fail(user.id).await?;
    assert_eq!(after_refund.tokens, 2);

    Ok(())
}

#[laravel::test(app = app_with_ai_and_polar)]
async fn replicate_generation_does_not_refund_after_provider_accepts_and_fails(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("public")?;
    let user = User::factory().with_tokens(2).create().await?;

    let session_id = app
        .post("/app/sessions")
        .acting_as(&user)
        .json(json!({ "name": "Replicate Billing" }))
        .await
        .json()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Prediction accepted (201) -> poll returns failed (non-moderation): billed, no refund
    let _http = client::fake().with(
        "api.replicate.com/*",
        client::sequence()
            .push(client::response().status(201).json(json!({
                "id": "pred_123",
                "status": "starting",
            })))
            .push(json!({
                "id": "pred_123",
                "status": "failed",
                "error": "CUDA out of memory",
            })),
    );

    let res = app
        .post(format!("/app/sessions/{session_id}/ai/generate/replicate"))
        .acting_as(&user)
        .json(json!({
            "prompt": "cyberpunk city",
            "imageData": tiny_png_data_url(),
            "weight": 0.85,
        }))
        .await;
    res.assert_ok().assert_json_path("success", false);

    let reloaded = User::find_or_fail(user.id).await?;
    assert_eq!(reloaded.tokens, 1);

    Ok(())
}

#[laravel::test(app = app_with_ai_and_polar)]
async fn zero_token_user_cannot_start_ai_generation(app: Application) -> laravel::Result<()> {
    let user = User::factory().with_tokens(0).create().await?;

    let session_id = app
        .post("/app/sessions")
        .acting_as(&user)
        .json(json!({ "name": "Empty Balance" }))
        .await
        .json()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    app.post(format!("/app/sessions/{session_id}/ai/generate/gemini"))
        .acting_as(&user)
        .json(json!({
            "prompt": "ocean waves",
            "imageData": tiny_png_data_url(),
        }))
        .await
        .assert_ok()
        .assert_json_path("success", false);

    Ok(())
}

#[laravel::test(app = app_with_ai_and_polar)]
async fn polar_checkout_and_signed_webhook_credit_tokens_idempotently(
    app: Application,
) -> laravel::Result<()> {
    let user = User::factory().with_tokens(5).create().await?;

    // Checkout creation hits Polar API
    let _http = client::fake().with(
        "api.polar.sh/*",
        client::response().status(201).json(json!({
            "id": "chk_test_1",
            "url": "https://polar.sh/checkout/chk_test_1",
            "amount": 499,
            "currency": "usd",
            "product_id": "prod_50",
            "external_customer_id": user.id.to_string(),
        })),
    );

    app.post("/app/billing/checkout")
        .acting_as(&user)
        .json(json!({ "packageKey": "50_tokens" }))
        .await
        .assert_ok()
        .assert_json(json!({
            "checkoutUrl": "https://polar.sh/checkout/chk_test_1",
            "checkoutId": "chk_test_1",
        }));

    let body = serde_json::to_string(&json!({
        "type": "checkout.updated",
        "data": {
            "id": "chk_test_1",
            "status": "succeeded",
            "product_id": "prod_50",
            "amount": 499,
            "currency": "usd",
            "external_customer_id": user.id.to_string(),
        }
    }))?;

    let now_ts = laravel::now().timestamp().as_second().to_string();
    let msg_id = "msg_polar_1";
    let valid_sig = sign_polar_webhook("dGVzdC1wb2xhci1zZWNyZXQ=", msg_id, &now_ts, &body);

    // Invalid signature -> 401
    app.post("/api/webhooks/polar")
        .header("content-type", "application/json")
        .header("webhook-id", msg_id)
        .header("webhook-timestamp", &now_ts)
        .header("webhook-signature", "v1,deadbeef")
        .body(body.clone())
        .await
        .assert_unauthorized();

    // Stale timestamp -> 401
    let stale_ts = (laravel::now().timestamp().as_second() - 1000).to_string();
    let stale_sig = sign_polar_webhook("dGVzdC1wb2xhci1zZWNyZXQ=", msg_id, &stale_ts, &body);
    app.post("/api/webhooks/polar")
        .header("content-type", "application/json")
        .header("webhook-id", msg_id)
        .header("webhook-timestamp", &stale_ts)
        .header("webhook-signature", &stale_sig)
        .body(body.clone())
        .await
        .assert_unauthorized();

    // Valid webhook credits 50 tokens (5 -> 55)
    app.post("/api/webhooks/polar")
        .header("content-type", "application/json")
        .header("webhook-id", msg_id)
        .header("webhook-timestamp", &now_ts)
        .header("webhook-signature", &valid_sig)
        .body(body.clone())
        .await
        .assert_ok();

    assert_eq!(User::find_or_fail(user.id).await?.tokens, 55);

    // Duplicate delivery is idempotent (remains 55)
    app.post("/api/webhooks/polar")
        .header("content-type", "application/json")
        .header("webhook-id", msg_id)
        .header("webhook-timestamp", &now_ts)
        .header("webhook-signature", &valid_sig)
        .body(body.clone())
        .await
        .assert_ok();

    assert_eq!(User::find_or_fail(user.id).await?.tokens, 55);

    Ok(())
}

#[laravel::test(app = app_with_ai_and_polar)]
async fn polar_webhook_accepts_raw_utf8_polar_whsec_secret(
    app: Application,
) -> laravel::Result<()> {
    let user = User::factory().with_tokens(1).create().await?;

    let _http = client::fake().with(
        "api.polar.sh/v1/checkouts/*",
        client::response().status(201).json(json!({
            "id": "chk_raw_1",
            "url": "https://polar.sh/checkout/chk_raw_1",
            "amount": 999,
            "currency": "usd",
            "product_id": "prod_125",
            "external_customer_id": user.id.to_string(),
        })),
    );

    app.post("/app/billing/checkout")
        .acting_as(&user)
        .json(json!({ "packageKey": "125_tokens" }))
        .await
        .assert_ok();

    let body = serde_json::to_string(&json!({
        "type": "checkout.updated",
        "data": {
            "id": "chk_raw_1",
            "status": "succeeded",
            "product_id": "prod_125",
            "amount": 999,
            "currency": "usd",
            "external_customer_id": user.id.to_string(),
        }
    }))?;

    // Sign with the literal UTF-8 bytes of the full POLAR_WEBHOOK_SECRET string
    // (including the `whsec_` prefix), matching Polar's real Standard Webhooks format.
    let now_ts = laravel::now().timestamp().as_second().to_string();
    let msg_id = "msg_polar_raw_1";
    let mut mac = Hmac::<Sha256>::new_from_slice(b"whsec_dGVzdC1wb2xhci1zZWNyZXQ=").unwrap();
    mac.update(format!("{msg_id}.{now_ts}.{body}").as_bytes());
    let raw_polar_sig = format!("v1,{}", STANDARD.encode(mac.finalize().into_bytes()));

    app.post("/api/webhooks/polar")
        .header("content-type", "application/json")
        .header("webhook-id", msg_id)
        .header("webhook-timestamp", &now_ts)
        .header("webhook-signature", &raw_polar_sig)
        .body(body)
        .await
        .assert_ok();

    assert_eq!(User::find_or_fail(user.id).await?.tokens, 126);
    Ok(())
}
