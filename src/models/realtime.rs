use laravel::db::Json;
use laravel::model::model;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;
use serde_json::Value;

use crate::models::PaintPoint;

#[model(table = "user_presence")]
pub struct UserPresence {
    pub id: Uuid,
    pub session_id: Uuid,
    pub user_id: Option<i64>,
    #[serde(skip)]
    pub guest_id: Option<String>,
    pub user_color: String,
    pub user_name: String,
    #[default]
    pub cursor_x: f64,
    #[default]
    pub cursor_y: f64,
    #[default]
    pub is_drawing: bool,
    #[default]
    pub current_tool: String,
    pub last_seen: Timestamp,
    #[serde(skip)]
    pub leave_token: String,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[model]
pub struct LiveStroke {
    pub id: Uuid,
    pub session_id: Uuid,
    pub user_id: Option<i64>,
    #[serde(skip)]
    pub guest_id: Option<String>,
    pub user_color: String,
    pub user_name: String,
    pub points: Json<Vec<PaintPoint>>,
    pub brush_color: String,
    pub brush_size: f64,
    pub opacity: f64,
    #[default]
    pub color_mode: String,
    pub last_updated: Timestamp,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[model]
pub struct WebrtcSignal {
    pub id: Uuid,
    pub session_id: Uuid,
    pub from_peer_id: String,
    pub to_peer_id: String,
    pub signal_type: String,
    pub data: Value,
    pub timestamp: Timestamp,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[model]
pub struct ViewerState {
    pub id: Uuid,
    pub session_id: Uuid,
    pub viewer_id: String,
    #[default]
    pub last_acked_stroke_order: i64,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserPresenceDto {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(rename = "_creationTime")]
    pub creation_time: i64,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    pub user_color: String,
    pub user_name: String,
    pub cursor_x: f64,
    pub cursor_y: f64,
    pub is_drawing: bool,
    pub current_tool: String,
    pub last_seen: i64,
}

impl UserPresence {
    pub fn to_dto(&self) -> UserPresenceDto {
        UserPresenceDto {
            id: self.id.to_string(),
            creation_time: self.created_at.as_millisecond(),
            session_id: self.session_id.to_string(),
            user_id: self.user_id.map(|id| id.to_string()),
            user_color: self.user_color.clone(),
            user_name: self.user_name.clone(),
            cursor_x: self.cursor_x,
            cursor_y: self.cursor_y,
            is_drawing: self.is_drawing,
            current_tool: self.current_tool.clone(),
            last_seen: self.last_seen.as_millisecond(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveStrokeDto {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(rename = "_creationTime")]
    pub creation_time: i64,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    pub user_color: String,
    pub user_name: String,
    pub points: Vec<PaintPoint>,
    pub brush_color: String,
    pub brush_size: f64,
    pub opacity: f64,
    pub color_mode: String,
    pub last_updated: i64,
}

impl LiveStroke {
    pub fn to_dto(&self) -> LiveStrokeDto {
        LiveStrokeDto {
            id: self.id.to_string(),
            creation_time: self.created_at.as_millisecond(),
            session_id: self.session_id.to_string(),
            user_id: self.user_id.map(|id| id.to_string()),
            user_color: self.user_color.clone(),
            user_name: self.user_name.clone(),
            points: self.points.0.clone(),
            brush_color: self.brush_color.clone(),
            brush_size: self.brush_size,
            opacity: self.opacity,
            color_mode: self.color_mode.clone(),
            last_updated: self.last_updated.as_millisecond(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebrtcSignalDto {
    pub id: String,
    pub from_peer_id: String,
    #[serde(rename = "type")]
    pub signal_type: String,
    pub data: Value,
}

impl WebrtcSignal {
    pub fn to_dto(&self) -> WebrtcSignalDto {
        WebrtcSignalDto {
            id: self.id.to_string(),
            from_peer_id: self.from_peer_id.clone(),
            signal_type: self.signal_type.clone(),
            data: self.data.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewerStateDto {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(rename = "_creationTime")]
    pub creation_time: i64,
    pub session_id: String,
    pub viewer_id: String,
    pub last_acked_stroke_order: i64,
}

impl ViewerState {
    pub fn to_dto(&self) -> ViewerStateDto {
        ViewerStateDto {
            id: self.id.to_string(),
            creation_time: self.created_at.as_millisecond(),
            session_id: self.session_id.to_string(),
            viewer_id: self.viewer_id.clone(),
            last_acked_stroke_order: self.last_acked_stroke_order,
        }
    }
}
