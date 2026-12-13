use app::models::User;
use laravel::testing::prelude::*;

#[laravel::test]
async fn strokes_support_linear_undo_redo_and_clear_history(
    app: Application,
) -> laravel::Result<()> {
    let owner = User::factory().create().await?;

    let created = app
        .post("/app/sessions")
        .acting_as(&owner)
        .json(json!({ "name": "Stroke History" }))
        .await;
    created.assert_ok();
    let session_id = created.json()["sessionId"].as_str().unwrap().to_owned();

    // Add two strokes
    for idx in 1..=2 {
        app.post(format!("/app/sessions/{session_id}/strokes"))
            .acting_as(&owner)
            .json(json!({
                "userColor": "#111111",
                "points": [{ "x": idx as f64 * 10.0, "y": 20.0 }],
                "brushColor": "#000000",
                "brushSize": 5.0,
                "opacity": 1.0,
            }))
            .await
            .assert_ok();
    }

    app.get(format!("/app/sessions/{session_id}/strokes"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json_count(2);

    app.get(format!("/app/sessions/{session_id}/strokes/availability"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json(json!({ "canUndo": true, "canRedo": false }));

    // Undo stroke 2
    app.post(format!("/app/sessions/{session_id}/strokes/undo"))
        .acting_as(&owner)
        .json(json!({}))
        .await
        .assert_ok()
        .assert_json_path("undone", true);

    app.get(format!("/app/sessions/{session_id}/strokes"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json_count(1);

    app.get(format!("/app/sessions/{session_id}/strokes/availability"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json(json!({ "canUndo": true, "canRedo": true }));

    // Redo stroke 2
    app.post(format!("/app/sessions/{session_id}/strokes/redo"))
        .acting_as(&owner)
        .json(json!({}))
        .await
        .assert_ok()
        .assert_json_path("redone", true);

    app.get(format!("/app/sessions/{session_id}/strokes"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json_count(2);

    // Clear all strokes, then undo the clear, then redo the clear
    app.post(format!("/app/sessions/{session_id}/strokes/clear"))
        .acting_as(&owner)
        .json(json!({}))
        .await
        .assert_ok()
        .assert_json(json!({ "cleared": true }));

    app.get(format!("/app/sessions/{session_id}/strokes"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json_count(0);

    app.post(format!("/app/sessions/{session_id}/strokes/undo"))
        .acting_as(&owner)
        .json(json!({}))
        .await
        .assert_ok()
        .assert_json_path("undone", true);

    app.get(format!("/app/sessions/{session_id}/strokes"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json_count(2);

    app.post(format!("/app/sessions/{session_id}/strokes/redo"))
        .acting_as(&owner)
        .json(json!({}))
        .await
        .assert_ok()
        .assert_json_path("redone", true);

    app.get(format!("/app/sessions/{session_id}/strokes"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json_count(0);

    Ok(())
}

#[laravel::test]
async fn strokes_reject_cross_session_layer_and_spoofed_user_id(
    app: Application,
) -> laravel::Result<()> {
    let owner = User::factory().create().await?;
    let other = User::factory().create().await?;

    let s1 = app
        .post("/app/sessions")
        .acting_as(&owner)
        .json(json!({ "name": "S1" }))
        .await
        .json()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    let s2 = app
        .post("/app/sessions")
        .acting_as(&owner)
        .json(json!({ "name": "S2" }))
        .await
        .json()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    let s2_layers = app
        .get(format!("/app/sessions/{s2}/paint-layers"))
        .acting_as(&owner)
        .await;
    let s2_layer_id = s2_layers.json()[0]["_id"].as_str().unwrap().to_owned();

    // Cross-session layerId must be rejected
    app.post(format!("/app/sessions/{s1}/strokes"))
        .acting_as(&owner)
        .json(json!({
            "layerId": s2_layer_id,
            "userColor": "#000000",
            "points": [{ "x": 1.0, "y": 1.0 }],
            "brushColor": "#000000",
            "brushSize": 4.0,
            "opacity": 1.0,
        }))
        .await
        .assert_status(422);

    // Spoofed userId must be rejected
    app.post(format!("/app/sessions/{s1}/strokes"))
        .acting_as(&owner)
        .json(json!({
            "userId": other.id.to_string(),
            "userColor": "#000000",
            "points": [{ "x": 1.0, "y": 1.0 }],
            "brushColor": "#000000",
            "brushSize": 4.0,
            "opacity": 1.0,
        }))
        .await
        .assert_forbidden();

    Ok(())
}

#[laravel::test]
async fn paint_layers_crud_and_unified_reorder(app: Application) -> laravel::Result<()> {
    let owner = User::factory().create().await?;
    let session_id = app
        .post("/app/sessions")
        .acting_as(&owner)
        .json(json!({ "name": "Layers" }))
        .await
        .json()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Default Layer 1 exists on creation
    let initial = app
        .get(format!("/app/sessions/{session_id}/paint-layers"))
        .acting_as(&owner)
        .await;
    initial.assert_ok().assert_json_count(1);
    let layer1_id = initial.json()[0]["_id"].as_str().unwrap().to_owned();

    // Create Layer 2
    let created2 = app
        .post(format!("/app/sessions/{session_id}/paint-layers"))
        .acting_as(&owner)
        .json(json!({ "name": "Sketch Layer" }))
        .await;
    created2.assert_ok();
    let layer2_id = created2.json()["layerId"].as_str().unwrap().to_owned();

    // Update opacity & visibility
    app.patch(format!("/app/paint-layers/{layer2_id}"))
        .acting_as(&owner)
        .json(json!({ "opacity": 0.5, "visible": false }))
        .await
        .assert_ok();

    // Reorder Layer 1 above Layer 2
    app.post(format!("/app/sessions/{session_id}/layers/reorder"))
        .acting_as(&owner)
        .json(json!({ "layerId": layer1_id, "newOrder": 1 }))
        .await
        .assert_ok();

    let after_reorder = app
        .get(format!("/app/sessions/{session_id}/paint-layers"))
        .acting_as(&owner)
        .await;
    after_reorder.assert_ok();
    let layers = after_reorder.json();
    let l1_order = layers
        .as_array()
        .unwrap()
        .iter()
        .find(|l| l["_id"].as_str() == Some(layer1_id.as_str()))
        .unwrap()["layerOrder"]
        .as_i64()
        .unwrap();
    let l2_order = layers
        .as_array()
        .unwrap()
        .iter()
        .find(|l| l["_id"].as_str() == Some(layer2_id.as_str()))
        .unwrap()["layerOrder"]
        .as_i64()
        .unwrap();
    assert!(l1_order > l2_order);

    // Delete Layer 2 succeeds
    app.delete(format!("/app/paint-layers/{layer2_id}"))
        .acting_as(&owner)
        .await
        .assert_ok();

    app.get(format!("/app/sessions/{session_id}/paint-layers"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json_count(1);

    Ok(())
}

#[laravel::test]
async fn deleting_layer_with_undone_strokes_prunes_redo_stack_without_wedging(
    app: Application,
) -> laravel::Result<()> {
    let owner = User::factory().create().await?;
    let session_id = app
        .post("/app/sessions")
        .acting_as(&owner)
        .json(json!({ "name": "Redo After Layer Delete" }))
        .await
        .json()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    let layer1_id = app
        .get(format!("/app/sessions/{session_id}/paint-layers"))
        .acting_as(&owner)
        .await
        .json()[0]["_id"]
        .as_str()
        .unwrap()
        .to_owned();

    let layer2_id = app
        .post(format!("/app/sessions/{session_id}/paint-layers"))
        .acting_as(&owner)
        .json(json!({ "name": "Temp Layer" }))
        .await
        .json()["layerId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Draw stroke A on Layer 1, then stroke B on Layer 2
    app.post(format!("/app/sessions/{session_id}/strokes"))
        .acting_as(&owner)
        .json(json!({
            "layerId": layer1_id,
            "userColor": "#111111",
            "points": [{ "x": 10.0, "y": 10.0 }],
            "brushColor": "#000000",
            "brushSize": 5.0,
            "opacity": 1.0,
        }))
        .await
        .assert_ok();

    app.post(format!("/app/sessions/{session_id}/strokes"))
        .acting_as(&owner)
        .json(json!({
            "layerId": layer2_id,
            "userColor": "#222222",
            "points": [{ "x": 30.0, "y": 30.0 }],
            "brushColor": "#ff0000",
            "brushSize": 5.0,
            "opacity": 1.0,
        }))
        .await
        .assert_ok();

    // Undo both strokes (redo stack now has [A, B] with B on top)
    app.post(format!("/app/sessions/{session_id}/strokes/undo"))
        .acting_as(&owner)
        .json(json!({}))
        .await
        .assert_ok()
        .assert_json_path("undone", true);
    app.post(format!("/app/sessions/{session_id}/strokes/undo"))
        .acting_as(&owner)
        .json(json!({}))
        .await
        .assert_ok()
        .assert_json_path("undone", true);

    // Delete Layer 2 — removes stroke B's DeletedStroke row and prunes redo_stack
    app.delete(format!("/app/paint-layers/{layer2_id}"))
        .acting_as(&owner)
        .await
        .assert_ok();

    // Redo must still restore stroke A on Layer 1 cleanly (never wedge)
    app.post(format!("/app/sessions/{session_id}/strokes/redo"))
        .acting_as(&owner)
        .json(json!({}))
        .await
        .assert_ok()
        .assert_json_path("redone", true);

    app.get(format!("/app/sessions/{session_id}/strokes"))
        .acting_as(&owner)
        .await
        .assert_ok()
        .assert_json_count(1)
        .assert_json_path("0.layerId", &layer1_id);

    Ok(())
}
