use laravel::model::model;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;

#[model]
pub struct UploadedImage {
    pub id: Uuid,
    pub session_id: Uuid,
    pub user_id: Option<i64>,
    pub storage_path: String,
    pub filename: String,
    pub mime_type: String,
    pub width: i32,
    pub height: i32,
    pub x: f64,
    pub y: f64,
    #[default]
    pub scale: f64,
    pub scale_x: Option<f64>,
    pub scale_y: Option<f64>,
    #[default]
    pub rotation: f64,
    #[default]
    pub opacity: f64,
    #[default]
    pub layer_order: i32,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[model]
pub struct AiGeneratedImage {
    pub id: Uuid,
    pub session_id: Uuid,
    pub image_url: String,
    pub storage_path: Option<String>,
    pub width: i32,
    pub height: i32,
    pub x: f64,
    pub y: f64,
    #[default]
    pub scale: f64,
    pub scale_x: Option<f64>,
    pub scale_y: Option<f64>,
    #[default]
    pub rotation: f64,
    #[default]
    pub opacity: f64,
    #[default]
    pub layer_order: i32,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[model]
pub struct ImageUploadIntent {
    pub id: Uuid,
    pub session_id: Uuid,
    pub user_id: Option<i64>,
    pub expires_at: Timestamp,
    pub consumed_at: Option<Timestamp>,
    pub storage_path: Option<String>,
    #[serde(skip)]
    pub upload_token_hash: String,
    pub rate_key: String,
    pub uploaded_at: Option<Timestamp>,
    pub mime_type: Option<String>,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub abandoned_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionImageDto {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(rename = "_creationTime")]
    pub creation_time: i64,
    pub session_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub storage_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub width: i32,
    pub height: i32,
    pub x: f64,
    pub y: f64,
    pub scale: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale_x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale_y: Option<f64>,
    pub rotation: f64,
    pub opacity: f64,
    pub layer_order: i32,
    pub created_at: i64,
    #[serde(rename = "type")]
    pub image_type: &'static str,
}

impl UploadedImage {
    pub fn to_dto(&self, url: Option<String>) -> SessionImageDto {
        SessionImageDto {
            id: self.id.to_string(),
            creation_time: self.created_at.as_millisecond(),
            session_id: self.session_id.to_string(),
            user_id: self.user_id.map(|id| id.to_string()),
            storage_id: Some(self.storage_path.clone()),
            filename: Some(self.filename.clone()),
            mime_type: Some(self.mime_type.clone()),
            image_url: None,
            url,
            width: self.width,
            height: self.height,
            x: self.x,
            y: self.y,
            scale: self.scale,
            scale_x: self.scale_x,
            scale_y: self.scale_y,
            rotation: self.rotation,
            opacity: self.opacity,
            layer_order: self.layer_order,
            created_at: self.created_at.as_millisecond(),
            image_type: "uploaded",
        }
    }
}

impl AiGeneratedImage {
    pub fn to_dto(&self, fresh_url: Option<String>) -> SessionImageDto {
        let resolved = fresh_url.unwrap_or_else(|| self.image_url.clone());
        SessionImageDto {
            id: self.id.to_string(),
            creation_time: self.created_at.as_millisecond(),
            session_id: self.session_id.to_string(),
            user_id: None,
            storage_id: self.storage_path.clone(),
            filename: None,
            mime_type: None,
            image_url: Some(resolved.clone()),
            url: Some(resolved),
            width: self.width,
            height: self.height,
            x: self.x,
            y: self.y,
            scale: self.scale,
            scale_x: self.scale_x,
            scale_y: self.scale_y,
            rotation: self.rotation,
            opacity: self.opacity,
            layer_order: self.layer_order,
            created_at: self.created_at.as_millisecond(),
            image_type: "ai-generated",
        }
    }
}
