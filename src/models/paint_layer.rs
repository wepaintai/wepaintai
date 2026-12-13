use laravel::model::model;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;

#[model]
pub struct PaintLayer {
    pub id: Uuid,
    pub session_id: Uuid,
    pub name: String,
    #[default]
    pub layer_order: i32,
    #[default]
    pub visible: bool,
    #[default]
    pub opacity: f64,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub scale: Option<f64>,
    pub scale_x: Option<f64>,
    pub scale_y: Option<f64>,
    pub rotation: Option<f64>,
    pub created_by: Option<i64>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaintLayerDto {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(rename = "_creationTime")]
    pub creation_time: i64,
    pub session_id: String,
    pub name: String,
    pub layer_order: i32,
    pub visible: bool,
    pub opacity: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub y: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale_x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scale_y: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rotation: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_by: Option<String>,
    pub created_at: i64,
}

impl PaintLayer {
    pub fn to_dto(&self) -> PaintLayerDto {
        PaintLayerDto {
            id: self.id.to_string(),
            creation_time: self.created_at.as_millisecond(),
            session_id: self.session_id.to_string(),
            name: self.name.clone(),
            layer_order: self.layer_order,
            visible: self.visible,
            opacity: self.opacity,
            x: self.x,
            y: self.y,
            scale: self.scale,
            scale_x: self.scale_x,
            scale_y: self.scale_y,
            rotation: self.rotation,
            created_by: self.created_by.map(|id| id.to_string()),
            created_at: self.created_at.as_millisecond(),
        }
    }
}
