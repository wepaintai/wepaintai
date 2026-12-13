use laravel::db::Json;
use laravel::model::{Faker, IntoCreate, create, factory, model};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearHistoryEntry {
    pub batch_id: String,
    pub order: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedoStackEntry {
    pub kind: String,
    #[serde(rename = "ref")]
    pub entry_ref: String,
    pub order: i64,
}

#[model]
pub struct PaintingSession {
    pub id: Uuid,
    pub name: Option<String>,
    pub created_by: Option<i64>,
    #[serde(skip)]
    pub guest_owner_key: Option<String>,
    #[serde(skip)]
    pub edit_key: Option<String>,
    #[default]
    pub is_public: bool,
    #[default]
    pub canvas_width: i32,
    #[default]
    pub canvas_height: i32,
    pub background_image: Option<String>,
    #[default]
    pub stroke_counter: i64,
    #[default]
    pub paint_layer_order: i32,
    #[default]
    pub paint_layer_visible: bool,
    pub thumbnail_url: Option<String>,
    pub last_modified: Option<i64>,
    #[default]
    pub deleted_stroke_count: i32,
    pub last_deleted_stroke_order: Option<i64>,
    pub last_action: Option<String>,
    pub last_clear_batch_id: Option<String>,
    #[serde(skip)]
    pub clear_history: Option<Json<Vec<ClearHistoryEntry>>>,
    #[serde(skip)]
    pub redo_stack: Option<Json<Vec<RedoStackEntry>>>,
    pub ai_prompts: Option<Json<Vec<String>>>,
    pub deleted_at: Option<Timestamp>,
    #[serde(skip)]
    pub purge_started_at: Option<Timestamp>,
    #[serde(skip)]
    pub purge_turn: Option<i64>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizedSessionDto {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(rename = "_creationTime")]
    pub creation_time: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_by: Option<String>,
    pub has_guest_owner: bool,
    pub has_edit_link: bool,
    pub is_public: bool,
    pub canvas_width: i32,
    pub canvas_height: i32,
    pub stroke_counter: i64,
    pub paint_layer_order: i32,
    pub paint_layer_visible: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background_image: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_modified: Option<i64>,
    pub deleted_stroke_count: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_deleted_stroke_order: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_clear_batch_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai_prompts: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<i64>,
}

impl PaintingSession {
    pub fn to_sanitized_dto(&self) -> SanitizedSessionDto {
        SanitizedSessionDto {
            id: self.id.to_string(),
            creation_time: self.created_at.as_millisecond(),
            name: self.name.clone(),
            created_by: self.created_by.map(|id| id.to_string()),
            has_guest_owner: self.guest_owner_key.is_some(),
            has_edit_link: self.edit_key.is_some(),
            is_public: self.is_public,
            canvas_width: self.canvas_width,
            canvas_height: self.canvas_height,
            stroke_counter: self.stroke_counter,
            paint_layer_order: self.paint_layer_order,
            paint_layer_visible: self.paint_layer_visible,
            background_image: self.background_image.clone(),
            thumbnail_url: self.thumbnail_url.clone(),
            last_modified: self.last_modified,
            deleted_stroke_count: self.deleted_stroke_count,
            last_deleted_stroke_order: self.last_deleted_stroke_order,
            last_action: self.last_action.clone(),
            last_clear_batch_id: self.last_clear_batch_id.clone(),
            ai_prompts: self.ai_prompts.as_ref().map(|p| p.0.clone()),
            deleted_at: self.deleted_at.map(|ts| ts.as_millisecond()),
        }
    }

    pub fn clear_history_entries(&self) -> Vec<ClearHistoryEntry> {
        if let Some(entries) = &self.clear_history {
            return entries.0.clone();
        }
        if self.last_action.as_deref() == Some("clear")
            && let Some(batch_id) = &self.last_clear_batch_id
        {
            return vec![ClearHistoryEntry {
                batch_id: batch_id.clone(),
                order: 0,
            }];
        }
        Vec::new()
    }

    pub fn redo_stack_entries(&self) -> Vec<RedoStackEntry> {
        self.redo_stack
            .as_ref()
            .map(|r| r.0.clone())
            .unwrap_or_default()
    }
}

#[factory(PaintingSession)]
pub struct PaintingSessionFactory;

impl PaintingSessionFactory {
    fn definition(fake: &mut Faker) -> impl IntoCreate<PaintingSession> {
        create!(PaintingSession {
            name: format!("Painting {}", fake.word()),
            is_public: false,
            canvas_width: 1024_i32,
            canvas_height: 1024_i32,
            stroke_counter: 0_i64,
            paint_layer_order: 0_i32,
            paint_layer_visible: true,
        })
    }
}
