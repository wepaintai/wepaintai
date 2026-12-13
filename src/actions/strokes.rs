use laravel::db::{self, Json};
use laravel::model::{create, update};
use laravel::str::Uuid;
use serde::Serialize;

use crate::models::{
    AiGeneratedImage, ClearHistoryEntry, DeletedStroke, PaintLayer, PaintPoint, PaintingSession,
    RedoStackEntry, Stroke, UploadedImage,
};

const MAX_REDO_ENTRIES: usize = 100;
const MAX_UNDOABLE_CLEARS: usize = 20;

pub struct NewStrokeInput {
    pub layer_id: Option<Uuid>,
    pub user_id: Option<i64>,
    pub user_color: String,
    pub points: Vec<PaintPoint>,
    pub brush_color: String,
    pub brush_size: f64,
    pub opacity: f64,
    pub is_eraser: bool,
    pub color_mode: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoRedoAvailability {
    pub can_undo: bool,
    pub can_redo: bool,
    pub stroke_count: usize,
    pub deleted_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_stroke_id: Option<String>,
    pub cache_warmed: bool,
}

async fn next_stroke_order(session: &PaintingSession) -> laravel::Result<i64> {
    let top_live = Stroke::query()
        .filter(Stroke::session_id.eq(session.id))
        .order_by(Stroke::stroke_order.desc())
        .first()
        .await?;

    let top_deleted = DeletedStroke::query()
        .filter(DeletedStroke::session_id.eq(session.id))
        .order_by(DeletedStroke::stroke_order.desc())
        .first()
        .await?;

    let clear_max = session
        .clear_history_entries()
        .iter()
        .map(|entry| entry.order)
        .max()
        .unwrap_or(0);

    let max_seen = session
        .stroke_counter
        .max(top_live.map_or(0, |s| s.stroke_order))
        .max(top_deleted.map_or(0, |s| s.stroke_order))
        .max(clear_max);

    Ok(max_seen + 1)
}

async fn layer_belongs_to_session(session_id: Uuid, layer_id: Uuid) -> laravel::Result<bool> {
    if PaintLayer::query()
        .filter(PaintLayer::id.eq(layer_id) & PaintLayer::session_id.eq(session_id))
        .exists()
        .await?
    {
        return Ok(true);
    }
    if UploadedImage::query()
        .filter(UploadedImage::id.eq(layer_id) & UploadedImage::session_id.eq(session_id))
        .exists()
        .await?
    {
        return Ok(true);
    }
    if AiGeneratedImage::query()
        .filter(AiGeneratedImage::id.eq(layer_id) & AiGeneratedImage::session_id.eq(session_id))
        .exists()
        .await?
    {
        return Ok(true);
    }
    Ok(false)
}

async fn discard_history_entries(
    session_id: Uuid,
    entries: &[RedoStackEntry],
) -> laravel::Result<()> {
    for entry in entries {
        if entry.kind == "stroke" {
            if let Ok(deleted_id) = entry.entry_ref.parse::<Uuid>() {
                DeletedStroke::query()
                    .filter(
                        DeletedStroke::id.eq(deleted_id) & DeletedStroke::session_id.eq(session_id),
                    )
                    .delete()
                    .await?;
            }
        } else if entry.kind == "clear" {
            DeletedStroke::query()
                .filter(
                    DeletedStroke::session_id.eq(session_id)
                        & DeletedStroke::clear_batch_id.eq(&entry.entry_ref),
                )
                .delete()
                .await?;
        }
    }
    Ok(())
}

pub async fn add_stroke(session_id: Uuid, input: NewStrokeInput) -> laravel::Result<(Stroke, bool)> {
    db::transaction(async |_| {
        let mut session = PaintingSession::find_or_fail(session_id).await?;
        let stroke_order = next_stroke_order(&session).await?;
        let mut default_layer_created = false;

        let resolved_layer_id = if let Some(layer_id) = input.layer_id {
            if !layer_belongs_to_session(session_id, layer_id).await? {
                return Err(laravel::abort(422));
            }
            layer_id
        } else if let Some(default_layer) = PaintLayer::query()
            .filter(PaintLayer::session_id.eq(session_id))
            .order_by(PaintLayer::layer_order.asc())
            .first()
            .await?
        {
            default_layer.id
        } else {
            let next_order = crate::actions::layers::max_layer_order(session_id).await? + 1;
            let layer = create!(PaintLayer {
                session_id,
                name: "Layer 1",
                layer_order: next_order,
                visible: true,
                opacity: 1.0_f64,
                created_by: input.user_id,
            })
            .await?;
            default_layer_created = true;
            layer.id
        };

        let stroke = create!(Stroke {
            session_id,
            layer_id: Some(resolved_layer_id),
            user_id: input.user_id,
            user_color: input.user_color,
            points: Json(input.points),
            brush_color: input.brush_color,
            brush_size: input.brush_size,
            opacity: input.opacity,
            stroke_order,
            is_eraser: input.is_eraser,
            color_mode: input.color_mode,
        })
        .await?;

        let discarded = session.redo_stack_entries();
        let clear_history = session.clear_history_entries();
        let now_ms = laravel::now().timestamp().as_millisecond();

        update!(session {
            stroke_counter: stroke_order,
            clear_history: Some(Json(clear_history)),
            redo_stack: Some(Json(Vec::<RedoStackEntry>::new())),
            deleted_stroke_count: 0_i32,
            last_deleted_stroke_order: None::<i64>,
            last_action: None::<String>,
            last_clear_batch_id: None::<String>,
            last_modified: Some(now_ms),
        })
        .await?;

        discard_history_entries(session_id, &discarded).await?;

        Ok((stroke, default_layer_created))
    })
    .await
}

pub async fn undo_last(session_id: Uuid) -> laravel::Result<bool> {
    db::transaction(async |_| {
        let mut session = PaintingSession::find_or_fail(session_id).await?;
        let top_live = Stroke::query()
            .filter(Stroke::session_id.eq(session_id))
            .order_by(Stroke::stroke_order.desc())
            .first()
            .await?;

        let mut clear_history = session.clear_history_entries();
        let top_clear_order = clear_history.last().map(|c| c.order);

        let mut redo_stack = session.redo_stack_entries();
        let mut overflow = Vec::new();
        let now = laravel::now().timestamp();

        match (top_live, top_clear_order) {
            (Some(live), Some(clear_order)) if clear_order > live.stroke_order => {
                let clear = clear_history.pop().expect("top clear present");
                restore_clear_batch(session_id, &clear.batch_id).await?;
                redo_stack.push(RedoStackEntry {
                    kind: "clear".to_owned(),
                    entry_ref: clear.batch_id,
                    order: clear.order,
                });
            }
            (None, Some(_)) => {
                let clear = clear_history.pop().expect("top clear present");
                restore_clear_batch(session_id, &clear.batch_id).await?;
                redo_stack.push(RedoStackEntry {
                    kind: "clear".to_owned(),
                    entry_ref: clear.batch_id,
                    order: clear.order,
                });
            }
            (Some(live), _) => {
                let deleted = create!(DeletedStroke {
                    session_id: live.session_id,
                    layer_id: live.layer_id,
                    user_id: live.user_id,
                    user_color: live.user_color.clone(),
                    points: live.points.clone(),
                    brush_color: live.brush_color.clone(),
                    brush_size: live.brush_size,
                    opacity: live.opacity,
                    stroke_order: live.stroke_order,
                    is_eraser: live.is_eraser,
                    color_mode: live.color_mode.clone(),
                    deleted_at: now,
                    clear_batch_id: None::<String>,
                })
                .await?;
                let order = live.stroke_order;
                live.delete().await?;
                redo_stack.push(RedoStackEntry {
                    kind: "stroke".to_owned(),
                    entry_ref: deleted.id.to_string(),
                    order,
                });
            }
            (None, None) => return Ok(false),
        }

        if redo_stack.len() > MAX_REDO_ENTRIES {
            let excess = redo_stack.len() - MAX_REDO_ENTRIES;
            overflow = redo_stack.drain(0..excess).collect();
        }

        let deleted_count = redo_stack.len() as i32;
        let last_deleted_order = redo_stack.last().map(|r| r.order);
        let last_action = clear_history.last().map(|_| "clear".to_owned());
        let last_clear_batch = clear_history.last().map(|c| c.batch_id.clone());

        update!(session {
            clear_history: Some(Json(clear_history)),
            redo_stack: Some(Json(redo_stack)),
            deleted_stroke_count: deleted_count,
            last_deleted_stroke_order: last_deleted_order,
            last_action,
            last_clear_batch_id: last_clear_batch,
            last_modified: Some(now.as_millisecond()),
        })
        .await?;

        discard_history_entries(session_id, &overflow).await?;

        Ok(true)
    })
    .await
}

pub async fn redo_last(session_id: Uuid) -> laravel::Result<bool> {
    db::transaction(async |_| {
        let mut session = PaintingSession::find_or_fail(session_id).await?;
        let mut redo_stack = session.redo_stack_entries();
        if redo_stack.is_empty() {
            return Ok(false);
        }

        let mut clear_history = session.clear_history_entries();
        let now = laravel::now().timestamp();
        let mut redone = false;

        while let Some(entry) = redo_stack.pop() {
            if entry.kind == "stroke" {
                let Ok(deleted_id) = entry.entry_ref.parse::<Uuid>() else {
                    continue;
                };
                let Some(deleted) = DeletedStroke::query()
                    .filter(
                        DeletedStroke::id.eq(deleted_id) & DeletedStroke::session_id.eq(session_id),
                    )
                    .first()
                    .await?
                else {
                    continue;
                };

                create!(Stroke {
                    session_id: deleted.session_id,
                    layer_id: deleted.layer_id,
                    user_id: deleted.user_id,
                    user_color: deleted.user_color.clone(),
                    points: deleted.points.clone(),
                    brush_color: deleted.brush_color.clone(),
                    brush_size: deleted.brush_size,
                    opacity: deleted.opacity,
                    stroke_order: deleted.stroke_order,
                    is_eraser: deleted.is_eraser,
                    color_mode: deleted.color_mode.clone(),
                })
                .await?;

                deleted.delete().await?;
                redone = true;
                break;
            } else if entry.kind == "clear" {
                move_live_strokes_to_batch(session_id, &entry.entry_ref).await?;
                clear_history.push(ClearHistoryEntry {
                    batch_id: entry.entry_ref,
                    order: entry.order,
                });
                redone = true;
                break;
            }
        }

        let deleted_count = redo_stack.len() as i32;
        let last_deleted_order = redo_stack.last().map(|r| r.order);
        let last_action = clear_history.last().map(|_| "clear".to_owned());
        let last_clear_batch = clear_history.last().map(|c| c.batch_id.clone());

        update!(session {
            clear_history: Some(Json(clear_history)),
            redo_stack: Some(Json(redo_stack)),
            deleted_stroke_count: deleted_count,
            last_deleted_stroke_order: last_deleted_order,
            last_action,
            last_clear_batch_id: last_clear_batch,
            last_modified: Some(now.as_millisecond()),
        })
        .await?;

        Ok(redone)
    })
    .await
}

/// Remove any `redo_stack` stroke entries whose backing `DeletedStroke` row was
/// removed (for example when a paint or image layer is deleted).
pub async fn prune_dangling_redo_entries(session_id: Uuid) -> laravel::Result<()> {
    let Some(mut session) = PaintingSession::find(session_id).await? else {
        return Ok(());
    };
    let redo_stack = session.redo_stack_entries();
    if redo_stack.is_empty() {
        return Ok(());
    }

    let mut kept = Vec::with_capacity(redo_stack.len());
    let mut changed = false;
    for entry in redo_stack {
        if entry.kind == "stroke" {
            let exists = match entry.entry_ref.parse::<Uuid>() {
                Ok(deleted_id) => {
                    DeletedStroke::query()
                        .filter(
                            DeletedStroke::id.eq(deleted_id)
                                & DeletedStroke::session_id.eq(session_id),
                        )
                        .exists()
                        .await?
                }
                Err(_) => false,
            };
            if exists {
                kept.push(entry);
            } else {
                changed = true;
            }
        } else {
            kept.push(entry);
        }
    }

    if changed {
        let deleted_count = kept.len() as i32;
        let last_deleted_order = kept.last().map(|r| r.order);
        update!(session {
            redo_stack: Some(Json(kept)),
            deleted_stroke_count: deleted_count,
            last_deleted_stroke_order: last_deleted_order,
        })
        .await?;
    }

    Ok(())
}

pub async fn clear_session(session_id: Uuid) -> laravel::Result<bool> {
    db::transaction(async |_| {
        let mut session = PaintingSession::find_or_fail(session_id).await?;
        let live_exists = Stroke::query()
            .filter(Stroke::session_id.eq(session_id))
            .exists()
            .await?;
        if !live_exists {
            return Ok(false);
        }

        let clear_order = next_stroke_order(&session).await?;
        let batch_id = laravel::str::uuid7().to_string();
        move_live_strokes_to_batch(session_id, &batch_id).await?;

        let mut clear_history = session.clear_history_entries();
        clear_history.push(ClearHistoryEntry {
            batch_id: batch_id.clone(),
            order: clear_order,
        });

        let mut to_discard = session.redo_stack_entries();
        if clear_history.len() > MAX_UNDOABLE_CLEARS {
            let excess = clear_history.len() - MAX_UNDOABLE_CLEARS;
            for dropped in clear_history.drain(0..excess) {
                to_discard.push(RedoStackEntry {
                    kind: "clear".to_owned(),
                    entry_ref: dropped.batch_id,
                    order: dropped.order,
                });
            }
        }

        let now_ms = laravel::now().timestamp().as_millisecond();
        update!(session {
            stroke_counter: clear_order,
            clear_history: Some(Json(clear_history)),
            redo_stack: Some(Json(Vec::<RedoStackEntry>::new())),
            deleted_stroke_count: 0_i32,
            last_deleted_stroke_order: None::<i64>,
            last_action: Some("clear".to_owned()),
            last_clear_batch_id: Some(batch_id),
            last_modified: Some(now_ms),
        })
        .await?;

        discard_history_entries(session_id, &to_discard).await?;
        Ok(true)
    })
    .await
}

pub async fn delete_stroke(stroke: Stroke) -> laravel::Result<()> {
    let session_id = stroke.session_id;
    db::transaction(async |_| {
        stroke.delete().await?;
        if let Some(mut session) = PaintingSession::find(session_id).await? {
            update!(session {
                last_modified: Some(laravel::now().timestamp().as_millisecond()),
            })
            .await?;
        }
        Ok(())
    })
    .await
}

pub async fn undo_redo_availability(
    session: &PaintingSession,
) -> laravel::Result<UndoRedoAvailability> {
    let top_live = Stroke::query()
        .filter(Stroke::session_id.eq(session.id))
        .order_by(Stroke::stroke_order.desc())
        .first()
        .await?;
    let stroke_count = Stroke::query()
        .filter(Stroke::session_id.eq(session.id))
        .count()
        .await? as usize;

    let clear_history = session.clear_history_entries();
    let redo_stack = session.redo_stack_entries();

    let can_undo = top_live.is_some() || !clear_history.is_empty();
    let can_redo = !redo_stack.is_empty();

    Ok(UndoRedoAvailability {
        can_undo,
        can_redo,
        stroke_count,
        deleted_count: redo_stack.len(),
        last_stroke_id: top_live.map(|s| s.id.to_string()),
        cache_warmed: true,
    })
}

async fn move_live_strokes_to_batch(session_id: Uuid, batch_id: &str) -> laravel::Result<usize> {
    let strokes = Stroke::query()
        .filter(Stroke::session_id.eq(session_id))
        .get()
        .await?;
    let count = strokes.len();
    let now = laravel::now().timestamp();

    for stroke in strokes {
        create!(DeletedStroke {
            session_id: stroke.session_id,
            layer_id: stroke.layer_id,
            user_id: stroke.user_id,
            user_color: stroke.user_color.clone(),
            points: stroke.points.clone(),
            brush_color: stroke.brush_color.clone(),
            brush_size: stroke.brush_size,
            opacity: stroke.opacity,
            stroke_order: stroke.stroke_order,
            is_eraser: stroke.is_eraser,
            color_mode: stroke.color_mode.clone(),
            deleted_at: now,
            clear_batch_id: Some(batch_id.to_owned()),
        })
        .await?;
        stroke.delete().await?;
    }

    Ok(count)
}

async fn restore_clear_batch(session_id: Uuid, batch_id: &str) -> laravel::Result<usize> {
    let cleared = DeletedStroke::query()
        .filter(
            DeletedStroke::session_id.eq(session_id)
                & DeletedStroke::clear_batch_id.eq(batch_id),
        )
        .get()
        .await?;
    let count = cleared.len();

    for stroke in cleared {
        create!(Stroke {
            session_id: stroke.session_id,
            layer_id: stroke.layer_id,
            user_id: stroke.user_id,
            user_color: stroke.user_color.clone(),
            points: stroke.points.clone(),
            brush_color: stroke.brush_color.clone(),
            brush_size: stroke.brush_size,
            opacity: stroke.opacity,
            stroke_order: stroke.stroke_order,
            is_eraser: stroke.is_eraser,
            color_mode: stroke.color_mode.clone(),
        })
        .await?;
        stroke.delete().await?;
    }

    Ok(count)
}
