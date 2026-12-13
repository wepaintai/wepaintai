use app::models::{AiGeneration, User};
use laravel::model::create;
use laravel::storage;
use laravel::str::Uuid;
use laravel::testing::prelude::*;

/// Minimal valid 1x1 PNG binary (67 bytes).
const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

#[laravel::test]
async fn three_step_image_upload_validates_bytes_and_commits_layer(
    app: Application,
) -> laravel::Result<()> {
    let _disk = storage::fake("public")?;
    let owner = User::factory().create().await?;

    let session_id = app
        .post("/app/sessions")
        .acting_as(&owner)
        .json(json!({ "name": "Uploads" }))
        .await
        .json()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Step 1: Create single-use upload intent
    let intent_res = app
        .post(format!("/app/sessions/{session_id}/upload-intents"))
        .acting_as(&owner)
        .json(json!({}))
        .await;
    intent_res.assert_ok();
    let intent_id = intent_res.json()["intentId"].as_str().unwrap().to_owned();
    let upload_token = intent_res.json()["uploadToken"]
        .as_str()
        .unwrap()
        .to_owned();

    // Non-image payload (SVG/HTML spoof) is rejected with 415
    app.post("/api/uploads/image")
        .header("content-type", "image/png")
        .header("x-upload-intent", &intent_id)
        .header("x-upload-token", &upload_token)
        .body(b"<svg><script>alert(1)</script></svg>".as_slice())
        .await
        .assert_status(415);

    // Wrong upload token is rejected with 403
    app.post("/api/uploads/image")
        .header("content-type", "image/png")
        .header("x-upload-intent", &intent_id)
        .header("x-upload-token", "0".repeat(64))
        .body(TINY_PNG)
        .await
        .assert_forbidden();

    // Step 2: Upload valid PNG bytes
    app.post("/api/uploads/image")
        .header("content-type", "image/png")
        .header("x-upload-intent", &intent_id)
        .header("x-upload-token", &upload_token)
        .body(TINY_PNG)
        .await
        .assert_ok()
        .assert_json(json!({
            "ok": true,
            "mimeType": "image/png",
            "width": 1,
            "height": 1,
        }));

    // Step 2 cannot be replayed on the same intent (409)
    app.post("/api/uploads/image")
        .header("content-type", "image/png")
        .header("x-upload-intent", &intent_id)
        .header("x-upload-token", &upload_token)
        .body(TINY_PNG)
        .await
        .assert_status(409);

    // Step 3: Commit image upload into a session layer
    let commit_res = app
        .post(format!("/app/sessions/{session_id}/images/commit"))
        .acting_as(&owner)
        .json(json!({
            "intentId": intent_id,
            "uploadToken": upload_token,
            "filename": "pixel.png",
            "x": 400.0,
            "y": 300.0,
            "canvasWidth": 800.0,
            "canvasHeight": 600.0,
        }))
        .await;
    commit_res.assert_ok();
    let image_id = commit_res.json()["imageId"].as_str().unwrap().to_owned();

    // Committed image appears in session images list
    app.get(format!("/app/sessions/{session_id}/images"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json_count(1)
        .assert_json_path("0._id", &image_id)
        .assert_json_path("0.filename", "pixel.png")
        .assert_json_path("0.type", "uploaded");

    // Transform update works
    app.patch(format!("/app/images/{image_id}"))
        .acting_as(&owner)
        .json(json!({ "x": 120.0, "y": 240.0, "opacity": 0.7 }))
        .await
        .assert_ok();

    // Deleting the uploaded image removes it from the session
    app.delete(format!("/app/images/{image_id}"))
        .acting_as(&owner)
        .await
        .assert_ok();

    app.get(format!("/app/sessions/{session_id}/images"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json_count(0);

    Ok(())
}

#[laravel::test]
async fn store_ai_image_only_accepts_owned_ai_outputs_and_transfers_ownership(
    app: Application,
) -> laravel::Result<()> {
    let disk = storage::fake("public")?;
    let owner = User::factory().create().await?;

    let session_id = app
        .post("/app/sessions")
        .acting_as(&owner)
        .json(json!({ "name": "AI Placement" }))
        .await
        .json()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let session_uuid: Uuid = session_id.parse()?;

    // Foreign / arbitrary storage path must be rejected
    app.post(format!("/app/sessions/{session_id}/ai-images"))
        .acting_as(&owner)
        .json(json!({
            "storageId": "ai/does-not-belong.png",
            "width": 512,
            "height": 512,
        }))
        .await
        .assert_forbidden();

    // Seed a real completed AI generation output for this session
    let output_path = "ai/generated-test-1.png";
    disk.put(output_path, TINY_PNG).await?;

    let ai_gen = create!(AiGeneration {
        session_id: session_uuid,
        user_id: owner.id,
        prompt: "watercolor castle",
        status: "completed",
        provider: Some("gemini"),
        generated_image_path: Some(output_path),
        output_expires_at: Some((laravel::now() + 24.hours()).timestamp()),
        completed_at: Some(laravel::now().timestamp()),
    })
    .await?;

    // Placing the AI output transfers ownership and clears output_expires_at
    let place_res = app
        .post(format!("/app/sessions/{session_id}/ai-images"))
        .acting_as(&owner)
        .json(json!({
            "storageId": output_path,
            "width": 512,
            "height": 512,
            "canvasWidth": 800.0,
            "canvasHeight": 600.0,
        }))
        .await;
    place_res.assert_ok();

    let updated_gen = AiGeneration::find_or_fail(ai_gen.id).await?;
    assert!(updated_gen.output_expires_at.is_none());

    app.get(format!("/app/sessions/{session_id}/images"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json_count(1)
        .assert_json_path("0.type", "ai-generated")
        .assert_json_path("0.x", 400.0)
        .assert_json_path("0.y", 300.0);

    Ok(())
}
