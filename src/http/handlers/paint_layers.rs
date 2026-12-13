use laravel::auth::Auth;
use laravel::model::update;
use laravel::prelude::*;
use laravel::str::Uuid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::layers;
use crate::actions::session_access::{assert_can_modify_session, get_session_access};
use crate::events::broadcast_session_update;
use crate::http::handlers::{extract_keys_from_request, parse_json, parse_json_or_default};
use crate::models::{PaintLayer, PaintingSession, User};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessKeysBody {
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePaintLayerBody {
    pub name: String,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePaintLayerBody {
    pub name: Option<String>,
    pub visible: Option<bool>,
    pub opacity: Option<f64>,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub scale: Option<f64>,
    pub scale_x: Option<f64>,
    pub scale_y: Option<f64>,
    pub rotation: Option<f64>,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReorderLayerBody {
    pub layer_id: String,
    pub new_order: i32,
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePaintLayersBody {
    pub source_layer_id: Uuid,
    pub target_layer_id: Uuid,
    pub guest_key: Option<String>,
}

pub async fn index(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let Some(session) = PaintingSession::find(session_id).await? else {
        return Ok(Json(json!([])));
    };
    let user = auth.user().await?;
    let (guest_key, edit_key) = extract_keys_from_request(&request);
    if !get_session_access(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
    )
    .can_read
    {
        return Ok(Json(json!([])));
    }

    let list = PaintLayer::query()
        .filter(PaintLayer::session_id.eq(session_id))
        .order_by(PaintLayer::layer_order.asc())
        .get()
        .await?;
    let dtos: Vec<_> = list.iter().map(PaintLayer::to_dto).collect();
    Ok(Json(json!(dtos)))
}

pub async fn store(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: CreatePaintLayerBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    let session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
        false,
    )?;

    let name = body.name.trim().chars().take(120).collect::<String>();
    let name = if name.is_empty() {
        "Layer".to_owned()
    } else {
        name
    };

    let layer = layers::create_paint_layer(session_id, name, user.as_ref().map(|u| u.id)).await?;
    let dto = layer.to_dto();
    broadcast_session_update(session_id, "layers", json!({ "layer": dto })).await;

    Ok(Json(json!({
        "layerId": layer.id.to_string(),
        "layer": layer.to_dto(),
    })))
}

pub async fn ensure_default(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: AccessKeysBody = parse_json_or_default(&request);
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    let session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
        false,
    )?;

    let (layer, created) =
        layers::ensure_default_paint_layer(session_id, user.as_ref().map(|u| u.id)).await?;
    if created {
        broadcast_session_update(session_id, "layers", json!({})).await;
    }
    Ok(Json(json!({
        "layerId": layer.id.to_string(),
        "layer": layer.to_dto(),
    })))
}

pub async fn update_layer(
    Params(layer_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: UpdatePaintLayerBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    for val in [
        body.opacity,
        body.x,
        body.y,
        body.scale,
        body.scale_x,
        body.scale_y,
        body.rotation,
    ]
    .into_iter()
    .flatten()
    {
        if !val.is_finite() {
            return Err(laravel::abort(422));
        }
    }

    let mut layer = PaintLayer::find(layer_id).await?.or_abort(404)?;
    let session = PaintingSession::find(layer.session_id)
        .await?
        .or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
        false,
    )?;

    let name = body
        .name
        .map(|n| n.trim().chars().take(120).collect::<String>())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| layer.name.clone());
    let visible = body.visible.unwrap_or(layer.visible);
    let opacity = body.opacity.unwrap_or(layer.opacity).clamp(0.0, 1.0);
    let x = body.x.or(layer.x);
    let y = body.y.or(layer.y);
    let scale = body.scale.or(layer.scale);
    let scale_x = body.scale_x.or(body.scale).or(layer.scale_x);
    let scale_y = body.scale_y.or(body.scale).or(layer.scale_y);
    let rotation = body.rotation.or(layer.rotation);

    update!(layer {
        name,
        visible,
        opacity,
        x,
        y,
        scale,
        scale_x,
        scale_y,
        rotation,
    })
    .await?;

    broadcast_session_update(layer.session_id, "layers", json!({})).await;
    Ok(Json(json!({
        "layerId": layer.id.to_string(),
        "layer": layer.to_dto(),
    })))
}

pub async fn destroy(
    Params(layer_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, _) = extract_keys_from_request(&request);
    let layer = PaintLayer::find(layer_id).await?.or_abort(404)?;
    let session = PaintingSession::find(layer.session_id)
        .await?
        .or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(&session, user.as_ref(), hdr_guest.as_deref(), None, true)?;

    let session_id = layer.session_id;
    layers::delete_paint_layer(layer).await?;
    broadcast_session_update(session_id, "layers", json!({})).await;
    broadcast_session_update(session_id, "strokes", json!({})).await;
    broadcast_session_update(session_id, "images", json!({})).await;

    Ok(Json(json!({ "ok": true })))
}

pub async fn merge(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, _) = extract_keys_from_request(&request);
    let body: MergePaintLayersBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);

    let session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(&session, user.as_ref(), guest_key.as_deref(), None, true)?;

    let source = PaintLayer::find(body.source_layer_id)
        .await?
        .or_abort(404)?;
    let target = PaintLayer::find(body.target_layer_id)
        .await?
        .or_abort(404)?;
    if source.session_id != session_id || target.session_id != session_id {
        return Err(laravel::abort(422));
    }

    layers::merge_paint_layers(source, target).await?;
    broadcast_session_update(session_id, "layers", json!({})).await;
    broadcast_session_update(session_id, "strokes", json!({})).await;
    broadcast_session_update(session_id, "images", json!({})).await;

    Ok(Json(json!({ "ok": true })))
}

pub async fn reorder(
    Params(session_id): Params<Uuid>,
    auth: Auth<User>,
    request: Request,
) -> laravel::Result<Json<Value>> {
    let (hdr_guest, hdr_edit) = extract_keys_from_request(&request);
    let body: ReorderLayerBody = parse_json(&request)?;
    let guest_key = body.guest_key.or(hdr_guest);
    let edit_key = body.edit_key.or(hdr_edit);

    let session = PaintingSession::find(session_id).await?.or_abort(404)?;
    let user = auth.user().await?;
    assert_can_modify_session(
        &session,
        user.as_ref(),
        guest_key.as_deref(),
        edit_key.as_deref(),
        false,
    )?;

    layers::reorder_layer(session_id, &body.layer_id, body.new_order).await?;
    broadcast_session_update(session_id, "layers", json!({})).await;
    broadcast_session_update(session_id, "images", json!({})).await;

    Ok(Json(json!({ "ok": true })))
}
