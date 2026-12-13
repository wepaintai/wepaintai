use app::actions::ai_operations::cleanup_stale_operations;
use app::actions::storage_lifecycle::{
    cleanup_old_webrtc_signals, cleanup_stale_live_strokes, expire_unplaced_outputs,
};
use app::actions::tokens::{TokenOperationType, debit_user_for_operation};
use app::models::{AiGeneration, LiveStroke, PaintPoint, User, WebrtcSignal};
use laravel::db::Json as DbJson;
use laravel::model::create;
use laravel::storage;
use laravel::str::Uuid;
use laravel::testing::prelude::*;

#[laravel::test]
async fn presence_strips_secrets_and_beacon_validates_leave_token(
    app: Application,
) -> laravel::Result<()> {
    let owner = User::factory().create().await?;

    let session_id = app
        .post("/app/sessions")
        .acting_as(&owner)
        .json(json!({ "name": "Presence Test", "isPublic": true }))
        .await
        .json()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Upsert presence returns presenceId + leaveToken
    let upsert = app
        .post(format!("/app/sessions/{session_id}/presence"))
        .acting_as(&owner)
        .json(json!({
            "userColor": "#ff0000",
            "userName": "Owner",
            "cursorX": 42.0,
            "cursorY": 84.0,
            "isDrawing": true,
            "currentTool": "brush",
        }))
        .await;
    upsert.assert_ok();
    let presence_id = upsert.json()["presenceId"].as_str().unwrap().to_owned();
    let leave_token = upsert.json()["leaveToken"].as_str().unwrap().to_owned();
    assert!(!leave_token.is_empty());

    // Public presence listing must NOT expose leaveToken or guestId
    let list = app
        .get(format!("/app/sessions/{session_id}/presence"))
        .await;
    list.assert_ok()
        .assert_json_count(1)
        .assert_json_missing_path("0.leaveToken")
        .assert_json_missing_path("0.guestId");

    // Beacon with wrong leaveToken does NOT remove the row
    app.post("/api/presence/leave")
        .json(json!({
            "sessionId": session_id,
            "presenceId": presence_id,
            "leaveToken": "wrong-token",
        }))
        .await
        .assert_ok();

    app.get(format!("/app/sessions/{session_id}/presence"))
        .await
        .assert_ok()
        .assert_json_count(1);

    // Beacon with valid leaveToken removes the row
    app.post("/api/presence/leave")
        .json(json!({
            "sessionId": session_id,
            "presenceId": presence_id,
            "leaveToken": leave_token,
        }))
        .await
        .assert_ok();

    app.get(format!("/app/sessions/{session_id}/presence"))
        .await
        .assert_ok()
        .assert_json_count(0);

    Ok(())
}

#[laravel::test]
async fn webrtc_signaling_allows_editors_and_rejects_readonly_viewers(
    app: Application,
) -> laravel::Result<()> {
    let owner = User::factory().create().await?;
    let collaborator = User::factory().create().await?;
    let viewer = User::factory().create().await?;

    let session_id = app
        .post("/app/sessions")
        .acting_as(&owner)
        .json(json!({ "name": "P2P Room", "isPublic": true }))
        .await
        .json()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    let edit_key = app
        .post(format!("/app/sessions/{session_id}/edit-link/enable"))
        .acting_as(&owner)
        .json(json!({}))
        .await
        .json()["editKey"]
        .as_str()
        .unwrap()
        .to_owned();

    let owner_peer = owner.id.to_string();
    let collab_peer = collaborator.id.to_string();
    let viewer_peer = viewer.id.to_string();

    // Read-only viewer cannot join WebRTC signaling
    app.post(format!("/app/sessions/{session_id}/webrtc/join"))
        .acting_as(&viewer)
        .json(json!({ "peerId": viewer_peer }))
        .await
        .assert_forbidden();

    // Signed-in editor cannot impersonate another peerId
    app.post(format!("/app/sessions/{session_id}/webrtc/join"))
        .acting_as(&owner)
        .json(json!({ "peerId": collab_peer }))
        .await
        .assert_forbidden();

    // Owner joins and sends a signal to collaborator
    app.post(format!("/app/sessions/{session_id}/webrtc/join"))
        .acting_as(&owner)
        .json(json!({ "peerId": owner_peer }))
        .await
        .assert_ok()
        .assert_json(json!({ "mode": "mesh" }));

    app.post(format!("/app/sessions/{session_id}/webrtc/signals"))
        .acting_as(&owner)
        .json(json!({
            "fromPeerId": owner_peer,
            "toPeerId": collab_peer,
            "type": "offer",
            "data": { "sdp": "v=0..." },
        }))
        .await
        .assert_ok();

    // Owner cannot read signals addressed to collaborator
    app.get(format!(
        "/app/sessions/{session_id}/webrtc/signals?peerId={collab_peer}"
    ))
    .acting_as(&owner)
    .await
    .assert_forbidden();

    // Collaborator with edit key reads and deletes their own signal
    let fetched = app
        .get(format!(
            "/app/sessions/{session_id}/webrtc/signals?peerId={collab_peer}"
        ))
        .acting_as(&collaborator)
        .header("x-edit-key", &edit_key)
        .await;
    fetched.assert_ok().assert_json_count(1);
    let signal_id = fetched.json()[0]["id"].as_str().unwrap().to_owned();

    app.post(format!("/app/sessions/{session_id}/webrtc/signals/delete"))
        .acting_as(&collaborator)
        .header("x-edit-key", &edit_key)
        .json(json!({ "peerId": collab_peer, "signalIds": [signal_id] }))
        .await
        .assert_ok();

    app.get(format!(
        "/app/sessions/{session_id}/webrtc/signals?peerId={collab_peer}"
    ))
    .acting_as(&collaborator)
    .header("x-edit-key", &edit_key)
    .await
    .assert_ok()
    .assert_json_count(0);

    Ok(())
}

#[laravel::test]
async fn viewer_acks_advance_monotonically(app: Application) -> laravel::Result<()> {
    let owner = User::factory().create().await?;
    let other = User::factory().create().await?;
    let session_id = app
        .post("/app/sessions")
        .acting_as(&owner)
        .json(json!({ "name": "Viewer Ack" }))
        .await
        .json()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    let owner_vid = owner.id.to_string();

    // Cannot spoof another viewerId when signed in
    app.post(format!("/app/sessions/{session_id}/viewer-state"))
        .acting_as(&owner)
        .json(json!({ "viewerId": other.id.to_string(), "lastAckedStrokeOrder": 5 }))
        .await
        .assert_forbidden();

    app.post(format!("/app/sessions/{session_id}/viewer-state"))
        .acting_as(&owner)
        .json(json!({ "viewerId": owner_vid, "lastAckedStrokeOrder": 5 }))
        .await
        .assert_ok();

    // Lower non-zero order does not regress state
    app.post(format!("/app/sessions/{session_id}/viewer-state"))
        .acting_as(&owner)
        .json(json!({ "viewerId": owner_vid, "lastAckedStrokeOrder": 2 }))
        .await
        .assert_ok();

    app.get(format!(
        "/app/sessions/{session_id}/viewer-state?viewerId={owner_vid}"
    ))
    .acting_as(&owner)
    .await
    .assert_ok()
    .assert_json_path("lastAckedStrokeOrder", 5);

    // Explicit reset to 0 on canvas clear succeeds
    app.post(format!("/app/sessions/{session_id}/viewer-state"))
        .acting_as(&owner)
        .json(json!({ "viewerId": owner_vid, "lastAckedStrokeOrder": 0 }))
        .await
        .assert_ok();

    app.get(format!(
        "/app/sessions/{session_id}/viewer-state?viewerId={owner_vid}"
    ))
    .acting_as(&owner)
    .await
    .assert_ok()
    .assert_json_path("lastAckedStrokeOrder", 0);

    Ok(())
}

#[laravel::test]
async fn scheduled_cleanup_tasks_reclaim_stale_records_and_unplaced_outputs(
    app: Application,
) -> laravel::Result<()> {
    let disk = storage::fake("public")?;
    let owner = User::factory().with_tokens(4).create().await?;

    let session_id = app
        .post("/app/sessions")
        .acting_as(&owner)
        .json(json!({ "name": "Maintenance" }))
        .await
        .json()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let session_uuid: Uuid = session_id.parse()?;

    // Seed stale live stroke, old WebRTC signal, stuck pending AI generation, and expired unplaced output
    create!(LiveStroke {
        session_id: session_uuid,
        user_id: owner.id,
        user_name: "Alice",
        user_color: "#000000",
        points: DbJson(vec![PaintPoint {
            x: 1.0,
            y: 1.0,
            pressure: None,
        }]),
        brush_color: "#000000",
        brush_size: 4.0_f64,
        opacity: 1.0_f64,
        last_updated: laravel::now().timestamp(),
    })
    .await?;

    create!(WebrtcSignal {
        session_id: session_uuid,
        from_peer_id: "a",
        to_peer_id: "b",
        signal_type: "offer",
        data: json!({}),
        timestamp: laravel::now().timestamp(),
    })
    .await?;

    let stale_op = create!(AiGeneration {
        session_id: session_uuid,
        user_id: owner.id,
        prompt: "stuck pending job",
        status: "pending",
        provider: Some("gemini"),
    })
    .await?;
    debit_user_for_operation(
        owner.id,
        TokenOperationType::AiGeneration,
        &stale_op.id.to_string(),
        None,
    )
    .await?;
    assert_eq!(User::find_or_fail(owner.id).await?.tokens, 3);

    let expired_blob = "ai/unplaced-expired.png";
    disk.put(expired_blob, b"fake-png-bytes".as_slice()).await?;
    create!(AiGeneration {
        session_id: session_uuid,
        user_id: owner.id,
        prompt: "abandoned output",
        status: "completed",
        provider: Some("gemini"),
        generated_image_path: Some(expired_blob),
        output_expires_at: Some((laravel::now() + 1.hours()).timestamp()),
        completed_at: Some(laravel::now().timestamp()),
    })
    .await?;

    app.travel(2.hours());

    assert_eq!(cleanup_stale_live_strokes().await?, 1);
    assert_eq!(cleanup_old_webrtc_signals().await?, 1);
    assert_eq!(cleanup_stale_operations().await?, 1);
    assert_eq!(expire_unplaced_outputs().await?, 1);

    // Stuck pending job was marked failed and refunded 1 token (3 -> 4)
    assert_eq!(AiGeneration::find_or_fail(stale_op.id).await?.status, "failed");
    assert_eq!(User::find_or_fail(owner.id).await?.tokens, 4);
    assert!(!disk.exists(expired_blob).await?);

    Ok(())
}

fn app_with_reverb() -> Application {
    app::testing::configure()
        .with_envs([
            ("BROADCAST_CONNECTION", "reverb"),
            ("REVERB_APP_ID", "test-app"),
            ("REVERB_APP_KEY", "test-key"),
            ("REVERB_APP_SECRET", "test-secret"),
        ])
        .create()
}

#[laravel::test(app = app_with_reverb)]
async fn two_unauthenticated_guests_can_collaborate_with_edit_link_presence_webrtc_and_reverb_auth(
    app: Application,
) -> laravel::Result<()> {
    let guest_a_key = "guest-owner-secret-key-0001";

    // Guest A (not signed in) creates a private canvas
    let created = app
        .post("/app/sessions")
        .json(json!({
            "name": "Guest Collab",
            "canvasWidth": 800,
            "canvasHeight": 600,
            "isPublic": false,
            "guestKey": guest_a_key,
        }))
        .await;
    created.assert_ok();
    let session_id = created.json()["sessionId"].as_str().unwrap().to_owned();

    // Guest A creates a collaborate edit link
    let enable_res = app
        .post(format!("/app/sessions/{session_id}/edit-link/enable"))
        .header("x-guest-key", guest_a_key)
        .json(json!({}))
        .await;
    enable_res.assert_ok();
    let edit_key = enable_res.json()["editKey"].as_str().unwrap().to_owned();

    // Guest B (not signed in) opens the session with editKey
    app.get(format!("/app/sessions/{session_id}"))
        .header("x-edit-key", &edit_key)
        .await
        .assert_ok()
        .assert_json(json!({
            "status": "ok",
            "isOwner": false,
            "canEdit": true,
        }));

    // Both Guest A and Guest B can authorize on the private Reverb channel
    let channel_name = format!("private-sessions.{session_id}");
    app.post("/broadcasting/auth")
        .header("x-guest-key", guest_a_key)
        .json(json!({ "socket_id": "123.456", "channel_name": &channel_name }))
        .await
        .assert_ok();

    app.post("/broadcasting/auth")
        .header("x-edit-key", &edit_key)
        .json(json!({ "socket_id": "123.789", "channel_name": &channel_name }))
        .await
        .assert_ok();

    // An unauthorized third guest is denied Reverb channel auth
    app.post("/broadcasting/auth")
        .json(json!({ "socket_id": "999.000", "channel_name": &channel_name }))
        .await
        .assert_forbidden();

    // Both guests register presence
    let pres_a = app
        .post(format!("/app/sessions/{session_id}/presence"))
        .header("x-guest-key", guest_a_key)
        .json(json!({
            "guestId": "guest-tab-a",
            "userColor": "#ff0000",
            "userName": "Guest A",
            "cursorX": 10.0,
            "cursorY": 20.0,
            "isDrawing": false,
            "currentTool": "brush",
        }))
        .await;
    pres_a.assert_ok();
    let peer_a = pres_a.json()["presenceId"].as_str().unwrap().to_owned();

    let pres_b = app
        .post(format!("/app/sessions/{session_id}/presence"))
        .header("x-edit-key", &edit_key)
        .json(json!({
            "guestId": "guest-tab-b",
            "userColor": "#00ff00",
            "userName": "Guest B",
            "cursorX": 30.0,
            "cursorY": 40.0,
            "isDrawing": false,
            "currentTool": "brush",
        }))
        .await;
    pres_b.assert_ok();
    let peer_b = pres_b.json()["presenceId"].as_str().unwrap().to_owned();
    assert_ne!(peer_a, peer_b);

    // Guest B joins WebRTC signaling and discovers Guest A by presence UUID
    let join_b = app
        .post(format!("/app/sessions/{session_id}/webrtc/join"))
        .header("x-edit-key", &edit_key)
        .json(json!({ "peerId": &peer_b }))
        .await;
    join_b.assert_ok().assert_json(json!({
        "peers": [&peer_a],
        "mode": "mesh",
    }));

    // Both guests draw strokes and read each other's strokes
    app.post(format!("/app/sessions/{session_id}/strokes"))
        .header("x-guest-key", guest_a_key)
        .json(json!({
            "userColor": "#ff0000",
            "points": [{ "x": 1.0, "y": 1.0 }],
            "brushColor": "#ff0000",
            "brushSize": 4.0,
            "opacity": 1.0,
        }))
        .await
        .assert_ok();

    app.post(format!("/app/sessions/{session_id}/strokes"))
        .header("x-edit-key", &edit_key)
        .json(json!({
            "userColor": "#00ff00",
            "points": [{ "x": 5.0, "y": 5.0 }],
            "brushColor": "#00ff00",
            "brushSize": 6.0,
            "opacity": 1.0,
        }))
        .await
        .assert_ok();

    app.get(format!("/app/sessions/{session_id}/strokes"))
        .header("x-edit-key", &edit_key)
        .await
        .assert_ok()
        .assert_json_count(2);

    Ok(())
}
