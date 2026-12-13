use app::actions::storage_lifecycle::purge_deleted_sessions;
use app::models::{PaintingSession, TokenTransaction, User};
use laravel::model::create;
use laravel::str::Uuid;
use laravel::testing::prelude::*;

#[laravel::test]
async fn guest_session_creation_access_and_claiming_by_signed_in_user(
    app: Application,
) -> laravel::Result<()> {
    let guest_key = "guest-secret-key-1234567890";

    let created = app
        .post("/app/sessions")
        .json(json!({
            "name": "Guest Sketch",
            "canvasWidth": 800,
            "canvasHeight": 600,
            "isPublic": false,
            "guestKey": guest_key,
        }))
        .await;
    created.assert_ok();
    let session_id = created.json()["sessionId"].as_str().unwrap().to_owned();

    // Anonymous caller without key gets unauthorized
    app.get(format!("/app/sessions/{session_id}"))
        .await
        .assert_ok()
        .assert_json(json!({ "status": "unauthorized" }));

    // Guest owner with guestKey gets owner + edit access
    app.get(format!("/app/sessions/{session_id}"))
        .header("x-guest-key", guest_key)
        .await
        .assert_ok()
        .assert_json(json!({
            "status": "ok",
            "isOwner": true,
            "canEdit": true,
            "session": {
                "name": "Guest Sketch",
                "hasGuestOwner": true,
                "isPublic": false,
            }
        }));

    // Signed-in user can claim the guest session with the valid guestKey
    let user = User::factory().create().await?;
    app.post(format!("/app/sessions/{session_id}/claim"))
        .acting_as(&user)
        .json(json!({ "guestKey": guest_key }))
        .await
        .assert_ok()
        .assert_json(json!({ "status": "claimed" }));

    // Old guestKey no longer grants access once claimed
    app.get(format!("/app/sessions/{session_id}"))
        .header("x-guest-key", guest_key)
        .await
        .assert_ok()
        .assert_json(json!({ "status": "unauthorized" }));

    // Claiming user now owns it
    app.get(format!("/app/sessions/{session_id}"))
        .acting_as(&user)
        .await
        .assert_ok()
        .assert_json(json!({
            "status": "ok",
            "isOwner": true,
            "canEdit": true,
        }));

    Ok(())
}

#[laravel::test]
async fn public_view_only_and_collaborate_edit_link_lifecycle(
    app: Application,
) -> laravel::Result<()> {
    let owner = User::factory().create().await?;
    let viewer = User::factory().create().await?;

    let created = app
        .post("/app/sessions")
        .acting_as(&owner)
        .json(json!({
            "name": "Collab Canvas",
            "canvasWidth": 1024,
            "canvasHeight": 768,
            "isPublic": true,
        }))
        .await;
    created.assert_ok();
    let session_id = created.json()["sessionId"].as_str().unwrap().to_owned();

    // Public viewer can read, cannot edit
    app.get(format!("/app/sessions/{session_id}"))
        .acting_as(&viewer)
        .await
        .assert_ok()
        .assert_json(json!({
            "status": "ok",
            "isOwner": false,
            "canEdit": false,
        }));

    // Public viewer cannot write strokes
    app.post(format!("/app/sessions/{session_id}/strokes"))
        .acting_as(&viewer)
        .json(json!({
            "userColor": "#ff0000",
            "points": [{ "x": 10.0, "y": 10.0 }],
            "brushColor": "#000000",
            "brushSize": 4.0,
            "opacity": 1.0,
        }))
        .await
        .assert_forbidden();

    // Owner enables collaborate edit link
    let enable_res = app
        .post(format!("/app/sessions/{session_id}/edit-link/enable"))
        .acting_as(&owner)
        .json(json!({}))
        .await;
    enable_res.assert_ok();
    let edit_key = enable_res.json()["editKey"].as_str().unwrap().to_owned();
    assert!(edit_key.len() >= 32);

    // Collaborator with editKey can edit (but is NOT owner)
    app.get(format!("/app/sessions/{session_id}"))
        .acting_as(&viewer)
        .header("x-edit-key", &edit_key)
        .await
        .assert_ok()
        .assert_json(json!({
            "status": "ok",
            "isOwner": false,
            "canEdit": true,
        }));

    // Collaborator can write a stroke
    app.post(format!("/app/sessions/{session_id}/strokes"))
        .acting_as(&viewer)
        .header("x-edit-key", &edit_key)
        .json(json!({
            "userColor": "#ff0000",
            "points": [{ "x": 10.0, "y": 10.0 }, { "x": 20.0, "y": 20.0 }],
            "brushColor": "#000000",
            "brushSize": 4.0,
            "opacity": 1.0,
        }))
        .await
        .assert_ok();

    // Collaborator cannot clear canvas (owner-only)
    app.post(format!("/app/sessions/{session_id}/strokes/clear"))
        .acting_as(&viewer)
        .header("x-edit-key", &edit_key)
        .json(json!({}))
        .await
        .assert_forbidden();

    // Collaborator joins presence; rotating edit link evicts collaborators
    app.post(format!("/app/sessions/{session_id}/presence"))
        .acting_as(&viewer)
        .header("x-edit-key", &edit_key)
        .json(json!({
            "userColor": "#ff0000",
            "userName": "Viewer",
            "cursorX": 100.0,
            "cursorY": 100.0,
            "isDrawing": false,
            "currentTool": "brush",
        }))
        .await
        .assert_ok();

    let rotate_res = app
        .post(format!("/app/sessions/{session_id}/edit-link/rotate"))
        .acting_as(&owner)
        .json(json!({}))
        .await;
    rotate_res.assert_ok();
    let rotated_key = rotate_res.json()["editKey"].as_str().unwrap().to_owned();
    assert_ne!(rotated_key, edit_key);

    // Old edit key is now rejected
    app.post(format!("/app/sessions/{session_id}/strokes"))
        .acting_as(&viewer)
        .header("x-edit-key", &edit_key)
        .json(json!({
            "userColor": "#ff0000",
            "points": [{ "x": 1.0, "y": 1.0 }],
            "brushColor": "#000000",
            "brushSize": 4.0,
            "opacity": 1.0,
        }))
        .await
        .assert_forbidden();

    // Collaborator's presence row was evicted
    app.get(format!("/app/sessions/{session_id}/presence"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json_count(0);

    // Owner revokes edit link completely
    app.post(format!("/app/sessions/{session_id}/edit-link/revoke"))
        .acting_as(&owner)
        .json(json!({}))
        .await
        .assert_ok()
        .assert_json(json!({ "editKey": null }));

    app.get(format!("/app/sessions/{session_id}/edit-link"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json(json!({ "editKey": null }));

    Ok(())
}

#[laravel::test]
async fn soft_delete_restore_and_30_day_purge_preserve_ledger(
    app: Application,
) -> laravel::Result<()> {
    let owner = User::factory().create().await?;

    let created = app
        .post("/app/sessions")
        .acting_as(&owner)
        .json(json!({ "name": "Temp Painting", "isPublic": false }))
        .await;
    created.assert_ok();
    let session_id = created.json()["sessionId"].as_str().unwrap().to_owned();
    let session_uuid: Uuid = session_id.parse()?;

    // Record a billing ledger row associated with this user
    create!(TokenTransaction {
        user_id: owner.id,
        amount: -1_i64,
        tx_type: "usage",
        description: "Test generation",
        balance: 9_i64,
    })
    .await?;

    // Soft delete hides session from library and show
    app.delete(format!("/app/sessions/{session_id}"))
        .acting_as(&owner)
        .await
        .assert_ok();

    app.get(format!("/app/sessions/{session_id}"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json(json!({ "status": "not_found" }));

    // Restoring within 30 days succeeds
    app.post(format!("/app/sessions/{session_id}/restore"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json(json!({ "status": "restored" }));

    app.get(format!("/app/sessions/{session_id}"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json(json!({ "status": "ok" }));

    // Soft delete again and travel past the 30-day grace window
    app.delete(format!("/app/sessions/{session_id}"))
        .acting_as(&owner)
        .await
        .assert_ok();

    app.travel(31.days());

    // Restore reports expired after grace period
    app.post(format!("/app/sessions/{session_id}/restore"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json(json!({ "status": "expired" }));

    // Purge permanently removes session + child layers, keeping token ledger intact
    let purged = purge_deleted_sessions().await?;
    assert_eq!(purged, 1);
    assert!(PaintingSession::find(session_uuid).await?.is_none());
    app.assert_database_has(
        "token_transactions",
        json!({ "user_id": owner.id, "description": "Test generation" }),
    )
    .await;

    Ok(())
}
