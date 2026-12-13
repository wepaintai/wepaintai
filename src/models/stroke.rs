use laravel::db::Json;
use laravel::model::model;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PaintPoint {
    pub x: f64,
    pub y: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pressure: Option<f64>,
}

#[model]
pub struct Stroke {
    pub id: Uuid,
    pub session_id: Uuid,
    pub layer_id: Option<Uuid>,
    pub user_id: Option<i64>,
    pub user_color: String,
    pub points: Json<Vec<PaintPoint>>,
    pub brush_color: String,
    pub brush_size: f64,
    pub opacity: f64,
    pub stroke_order: i64,
    #[default]
    pub is_eraser: bool,
    #[default]
    pub color_mode: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[model]
pub struct DeletedStroke {
    pub id: Uuid,
    pub session_id: Uuid,
    pub layer_id: Option<Uuid>,
    pub user_id: Option<i64>,
    pub user_color: String,
    pub points: Json<Vec<PaintPoint>>,
    pub brush_color: String,
    pub brush_size: f64,
    pub opacity: f64,
    pub stroke_order: i64,
    #[default]
    pub is_eraser: bool,
    #[default]
    pub color_mode: String,
    pub deleted_at: Timestamp,
    pub clear_batch_id: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StrokeDto {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(rename = "_creationTime")]
    pub creation_time: i64,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub layer_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    pub user_color: String,
    pub points: Vec<PaintPoint>,
    pub brush_color: String,
    pub brush_size: f64,
    pub opacity: f64,
    pub stroke_order: i64,
    pub is_eraser: bool,
    pub color_mode: String,
}

impl Stroke {
    pub fn to_dto(&self) -> StrokeDto {
        StrokeDto {
            id: self.id.to_string(),
            creation_time: self.created_at.as_millisecond(),
            session_id: self.session_id.to_string(),
            layer_id: self.layer_id.map(|id| id.to_string()),
            user_id: self.user_id.map(|id| id.to_string()),
            user_color: self.user_color.clone(),
            points: self.points.0.clone(),
            brush_color: self.brush_color.clone(),
            brush_size: self.brush_size,
            opacity: self.opacity,
            stroke_order: self.stroke_order,
            is_eraser: self.is_eraser,
            color_mode: self.color_mode.clone(),
        }
    }
}
