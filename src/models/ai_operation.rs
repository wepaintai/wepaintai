use laravel::model::model;
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Serialize;
use serde_json::Value;

#[model]
pub struct AiGeneration {
    pub id: Uuid,
    pub session_id: Uuid,
    pub user_id: i64,
    pub prompt: Option<String>,
    pub status: String,
    pub error: Option<String>,
    pub error_type: Option<String>,
    pub result_image_url: Option<String>,
    pub replicate_id: Option<String>,
    pub provider: Option<String>,
    pub canvas_snapshot_path: Option<String>,
    pub generated_image_path: Option<String>,
    pub placed_image_id: Option<Uuid>,
    pub placed_at: Option<Timestamp>,
    pub output_expires_at: Option<Timestamp>,
    pub completed_at: Option<Timestamp>,
    pub processing_started_at: Option<Timestamp>,
    pub processing_duration_ms: Option<i64>,
    pub metadata: Option<Value>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[model]
pub struct ImageMerge {
    pub id: Uuid,
    pub session_id: Uuid,
    pub user_id: i64,
    pub first_layer_id: String,
    pub second_layer_id: String,
    pub control_layer_id: Option<String>,
    pub merge_mode: String,
    pub status: String,
    pub error: Option<String>,
    pub result_image_url: Option<String>,
    pub merged_image_path: Option<String>,
    pub placed_image_id: Option<Uuid>,
    pub placed_at: Option<Timestamp>,
    pub output_expires_at: Option<Timestamp>,
    pub replicate_id: Option<String>,
    pub completed_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[model]
pub struct BackgroundRemoval {
    pub id: Uuid,
    pub session_id: Uuid,
    pub user_id: i64,
    pub target_layer_id: Option<String>,
    pub status: String,
    pub error: Option<String>,
    pub result_image_url: Option<String>,
    pub result_storage_path: Option<String>,
    pub placed_image_id: Option<Uuid>,
    pub placed_at: Option<Timestamp>,
    pub output_expires_at: Option<Timestamp>,
    pub replicate_id: Option<String>,
    pub completed_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[model]
pub struct UserPrompt {
    pub id: i64,
    pub user_id: i64,
    pub prompt: String,
    #[default]
    pub usage_count: i64,
    pub last_used: Timestamp,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiGenerationFeedItemDto {
    #[serde(rename = "_id")]
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    pub result_image_url: String,
    pub generated_image_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserPromptDto {
    pub prompt: String,
    pub usage_count: i64,
    pub last_used: i64,
}

impl UserPrompt {
    pub fn to_dto(&self) -> UserPromptDto {
        UserPromptDto {
            prompt: self.prompt.clone(),
            usage_count: self.usage_count,
            last_used: self.last_used.as_millisecond(),
        }
    }
}
