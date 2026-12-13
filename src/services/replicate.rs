use std::time::Duration;

use laravel::http::client;
use serde_json::{Value, json};

pub const REFUNDED_FAILURE_NOTE: &str = "Your token was refunded.";
pub const BILLED_FAILURE_NOTE: &str =
    "The AI provider already accepted this request, so the token was not refunded.";

pub enum CreatePredictionResult {
    Created { id: String },
    Rejected { http_status: u16, message: String },
}

pub enum PollPredictionResult {
    Succeeded { output: Value },
    Failed { error: String },
    Timeout,
    PollError { message: String },
}

pub async fn create_prediction(
    token: &str,
    version: &str,
    input: Value,
) -> CreatePredictionResult {
    let response = match client::post("https://api.replicate.com/v1/predictions")
        .header("Authorization", format!("Token {token}"))
        .json(json!({
            "version": version,
            "input": input,
        }))
        .await
    {
        Ok(resp) => resp,
        Err(error) => {
            return CreatePredictionResult::Rejected {
                http_status: 0,
                message: error.to_string(),
            };
        }
    };

    if !response.successful() {
        return CreatePredictionResult::Rejected {
            http_status: response.status().as_u16(),
            message: response.text().chars().take(500).collect(),
        };
    }

    match response.json::<Value>() {
        Ok(data) => {
            if let Some(id) = data["id"].as_str().filter(|s| !s.is_empty()) {
                CreatePredictionResult::Created { id: id.to_owned() }
            } else {
                CreatePredictionResult::Rejected {
                    http_status: 200,
                    message: "Missing prediction id in response".to_owned(),
                }
            }
        }
        Err(error) => CreatePredictionResult::Rejected {
            http_status: 200,
            message: error.to_string(),
        },
    }
}

pub async fn poll_prediction(
    token: &str,
    prediction_id: &str,
    timeout_secs: u64,
    base_interval_ms: u64,
) -> PollPredictionResult {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs.max(1));
    let url = format!("https://api.replicate.com/v1/predictions/{prediction_id}");
    let mut consecutive_transient = 0_u32;

    loop {
        if tokio::time::Instant::now() >= deadline {
            return PollPredictionResult::Timeout;
        }

        let response = match client::get(&url)
            .header("Authorization", format!("Token {token}"))
            .await
        {
            Ok(resp) => resp,
            Err(error) => {
                consecutive_transient += 1;
                if consecutive_transient >= 5 {
                    return PollPredictionResult::PollError {
                        message: error.to_string(),
                    };
                }
                let backoff = base_interval_ms.saturating_mul(1 << consecutive_transient.min(4));
                tokio::time::sleep(Duration::from_millis(backoff.min(10_000))).await;
                continue;
            }
        };

        let status_code = response.status().as_u16();
        if !response.successful() {
            let transient = matches!(status_code, 408 | 425 | 429 | 500..=599);
            if transient {
                consecutive_transient += 1;
                if consecutive_transient >= 5 {
                    return PollPredictionResult::PollError {
                        message: format!("Replicate status polling returned HTTP {status_code}"),
                    };
                }
                let backoff = base_interval_ms.saturating_mul(1 << consecutive_transient.min(4));
                tokio::time::sleep(Duration::from_millis(backoff.min(10_000))).await;
                continue;
            }
            return PollPredictionResult::PollError {
                message: format!("Replicate status polling failed with HTTP {status_code}"),
            };
        }

        consecutive_transient = 0;

        let Ok(payload) = response.json::<Value>() else {
            return PollPredictionResult::PollError {
                message: "Invalid JSON from Replicate status endpoint".to_owned(),
            };
        };

        match payload["status"].as_str() {
            Some("succeeded") => {
                return PollPredictionResult::Succeeded {
                    output: payload["output"].clone(),
                };
            }
            Some("failed") | Some("canceled") => {
                let error = payload["error"]
                    .as_str()
                    .unwrap_or("Prediction failed")
                    .to_owned();
                return PollPredictionResult::Failed { error };
            }
            _ => {
                tokio::time::sleep(Duration::from_millis(base_interval_ms.max(10))).await;
            }
        }
    }
}

pub async fn cancel_prediction(token: &str, prediction_id: &str) {
    let url = format!("https://api.replicate.com/v1/predictions/{prediction_id}/cancel");
    let _ = client::post(&url)
        .header("Authorization", format!("Token {token}"))
        .await;
}

/// Replicate Flux Kontext Pro sometimes returns a URL split into an array of
/// single-character strings; join those back into a complete URL.
pub fn extract_output_url(output: &Value) -> Option<String> {
    if let Some(s) = output.as_str() {
        return is_valid_http_url(s).then(|| s.to_owned());
    }

    if let Some(items) = output.as_array() {
        if items.is_empty() {
            return None;
        }

        let all_single_chars = items.len() > 10
            && items
                .iter()
                .all(|item| item.as_str().is_some_and(|s| s.len() == 1));
        if all_single_chars {
            let joined: String = items.iter().filter_map(Value::as_str).collect();
            return is_valid_http_url(&joined).then_some(joined);
        }

        for item in items {
            if let Some(s) = item.as_str()
                && is_valid_http_url(s)
            {
                return Some(s.to_owned());
            }
        }
    }

    None
}

fn is_valid_http_url(value: &str) -> bool {
    value.starts_with("https://") || value.starts_with("http://")
}

pub fn is_moderation_error(error: &str) -> bool {
    let lower = error.to_lowercase();
    lower.contains("e005")
        || lower.contains("flagged as sensitive")
        || lower.contains("nsfw")
        || lower.contains("safety")
        || lower.contains("moderation")
}
