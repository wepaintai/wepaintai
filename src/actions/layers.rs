use laravel::db;
use laravel::model::{create, update};
use laravel::str::Uuid;

use crate::models::{AiGeneratedImage, DeletedStroke, PaintLayer, PaintingSession, Stroke, UploadedImage};

pub async fn max_layer_order(session_id: Uuid) -> laravel::Result<i32> {
    let top_paint = PaintLayer::query()
        .filter(PaintLayer::session_id.eq(session_id))
        .order_by(PaintLayer::layer_order.desc())
        .first()
        .await?
        .map_or(-1, |l| l.layer_order);

    let top_uploaded = UploadedImage::query()
        .filter(UploadedImage::session_id.eq(session_id))
        .order_by(UploadedImage::layer_order.desc())
        .first()
        .await?
        .map_or(-1, |l| l.layer_order);

    let top_ai = AiGeneratedImage::query()
        .filter(AiGeneratedImage::session_id.eq(session_id))
        .order_by(AiGeneratedImage::layer_order.desc())
        .first()
        .await?
        .map_or(-1, |l| l.layer_order);

    Ok(top_paint.max(top_uploaded).max(top_ai))
}

pub async fn create_paint_layer(
    session_id: Uuid,
    name: String,
    created_by: Option<i64>,
) -> laravel::Result<PaintLayer> {
    let next_order = max_layer_order(session_id).await? + 1;
    create!(PaintLayer {
        session_id,
        name,
        layer_order: next_order,
        visible: true,
        opacity: 1.0_f64,
        created_by,
    })
    .await
}

pub async fn ensure_default_paint_layer(
    session_id: Uuid,
    created_by: Option<i64>,
) -> laravel::Result<(PaintLayer, bool)> {
    db::transaction(async |_| {
        if let Some(existing) = PaintLayer::query()
            .filter(PaintLayer::session_id.eq(session_id))
            .order_by(PaintLayer::layer_order.asc())
            .first()
            .await?
        {
            return Ok((existing, false));
        }

        let next_order = max_layer_order(session_id).await? + 1;
        let created = create!(PaintLayer {
            session_id,
            name: "Layer 1",
            layer_order: next_order,
            visible: true,
            opacity: 1.0_f64,
            created_by,
        })
        .await?;
        Ok((created, true))
    })
    .await
}

pub async fn delete_paint_layer(layer: PaintLayer) -> laravel::Result<()> {
    let session_id = layer.session_id;
    let layer_id = layer.id;

    db::transaction(async |_| {
        let all_paint_layers = PaintLayer::query()
            .filter(PaintLayer::session_id.eq(session_id))
            .order_by(PaintLayer::layer_order.asc())
            .get()
            .await?;

        if all_paint_layers.len() <= 1 {
            return Err(laravel::abort(422));
        }

        Stroke::query()
            .filter(Stroke::session_id.eq(session_id) & Stroke::layer_id.eq(layer_id))
            .delete()
            .await?;

        DeletedStroke::query()
            .filter(DeletedStroke::session_id.eq(session_id) & DeletedStroke::layer_id.eq(layer_id))
            .delete()
            .await?;

        layer.delete().await?;

        crate::actions::strokes::prune_dangling_redo_entries(session_id).await?;
        normalize_all_layer_orders(session_id).await?;

        Ok(())
    })
    .await
}

pub async fn merge_paint_layers(
    source: PaintLayer,
    target: PaintLayer,
) -> laravel::Result<()> {
    if source.session_id != target.session_id || source.id == target.id {
        return Err(laravel::abort(422));
    }

    let session_id = source.session_id;
    let source_id = source.id;
    let target_id = target.id;

    db::transaction(async |_| {
        let strokes = Stroke::query()
            .filter(Stroke::session_id.eq(session_id) & Stroke::layer_id.eq(source_id))
            .get()
            .await?;
        for mut stroke in strokes {
            update!(stroke {
                layer_id: Some(target_id),
            })
            .await?;
        }

        let deleted_strokes = DeletedStroke::query()
            .filter(
                DeletedStroke::session_id.eq(session_id) & DeletedStroke::layer_id.eq(source_id),
            )
            .get()
            .await?;
        for mut deleted in deleted_strokes {
            update!(deleted {
                layer_id: Some(target_id),
            })
            .await?;
        }

        source.delete().await?;

        normalize_all_layer_orders(session_id).await?;

        Ok(())
    })
    .await
}

enum UnifiedLayer {
    Paint(PaintLayer),
    LegacyPaint(PaintingSession),
    Uploaded(UploadedImage),
    Ai(AiGeneratedImage),
}

impl UnifiedLayer {
    fn id_str(&self) -> String {
        match self {
            Self::Paint(l) => l.id.to_string(),
            Self::LegacyPaint(_) => "painting-layer".to_owned(),
            Self::Uploaded(l) => l.id.to_string(),
            Self::Ai(l) => l.id.to_string(),
        }
    }

    fn order(&self) -> i32 {
        match self {
            Self::Paint(l) => l.layer_order,
            Self::LegacyPaint(s) => s.paint_layer_order,
            Self::Uploaded(l) => l.layer_order,
            Self::Ai(l) => l.layer_order,
        }
    }

    async fn set_order(self, new_order: i32) -> laravel::Result<()> {
        match self {
            Self::Paint(mut l) => {
                update!(l { layer_order: new_order }).await?;
            }
            Self::LegacyPaint(mut s) => {
                update!(s { paint_layer_order: new_order }).await?;
            }
            Self::Uploaded(mut l) => {
                update!(l { layer_order: new_order }).await?;
            }
            Self::Ai(mut l) => {
                update!(l { layer_order: new_order }).await?;
            }
        }
        Ok(())
    }
}

/// Unified layer reordering across paint layers, uploaded images, and AI images.
pub async fn reorder_layer(
    session_id: Uuid,
    layer_id: &str,
    new_order: i32,
) -> laravel::Result<()> {
    let layer_id = layer_id.to_owned();

    db::transaction(async |_| {
        let session = PaintingSession::find_or_fail(session_id).await?;
        let paint_layers = PaintLayer::query()
            .filter(PaintLayer::session_id.eq(session_id))
            .get()
            .await?;
        let uploaded_images = UploadedImage::query()
            .filter(UploadedImage::session_id.eq(session_id))
            .get()
            .await?;
        let ai_images = AiGeneratedImage::query()
            .filter(AiGeneratedImage::session_id.eq(session_id))
            .get()
            .await?;

        let mut all_layers: Vec<UnifiedLayer> = Vec::new();
        if paint_layers.is_empty() {
            all_layers.push(UnifiedLayer::LegacyPaint(session));
        } else {
            all_layers.extend(paint_layers.into_iter().map(UnifiedLayer::Paint));
        }
        all_layers.extend(uploaded_images.into_iter().map(UnifiedLayer::Uploaded));
        all_layers.extend(ai_images.into_iter().map(UnifiedLayer::Ai));

        all_layers.sort_by_key(UnifiedLayer::order);

        let Some(pos) = all_layers.iter().position(|l| l.id_str() == layer_id) else {
            return Err(laravel::abort(404));
        };

        let max_idx = all_layers.len().saturating_sub(1);
        let target_idx = new_order.clamp(0, max_idx as i32) as usize;

        let item = all_layers.remove(pos);
        all_layers.insert(target_idx, item);

        for (index, layer) in all_layers.into_iter().enumerate() {
            let order = index as i32;
            if layer.order() != order {
                layer.set_order(order).await?;
            }
        }

        Ok(())
    })
    .await
}

pub async fn normalize_all_layer_orders(session_id: Uuid) -> laravel::Result<()> {
    let paint_layers = PaintLayer::query()
        .filter(PaintLayer::session_id.eq(session_id))
        .get()
        .await?;
    let uploaded_images = UploadedImage::query()
        .filter(UploadedImage::session_id.eq(session_id))
        .get()
        .await?;
    let ai_images = AiGeneratedImage::query()
        .filter(AiGeneratedImage::session_id.eq(session_id))
        .get()
        .await?;

    let mut all_layers: Vec<UnifiedLayer> = Vec::new();
    all_layers.extend(paint_layers.into_iter().map(UnifiedLayer::Paint));
    all_layers.extend(uploaded_images.into_iter().map(UnifiedLayer::Uploaded));
    all_layers.extend(ai_images.into_iter().map(UnifiedLayer::Ai));
    all_layers.sort_by_key(UnifiedLayer::order);

    for (index, layer) in all_layers.into_iter().enumerate() {
        let order = index as i32;
        if layer.order() != order {
            layer.set_order(order).await?;
        }
    }

    Ok(())
}
