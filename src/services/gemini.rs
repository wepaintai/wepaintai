use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use laravel::http::client;
use laravel::prelude::*;
use serde_json::{Value, json};

pub enum GeminiResult {
    ImageBytes(Vec<u8>),
    Rejected(String),
    BilledFailure(String),
}

fn extract_mime_and_base64(image_data: &str) -> (&str, &str) {
    if let Some((prefix, data)) = image_data.split_once(',') {
        let mime = prefix
            .strip_prefix("data:")
            .and_then(|rest| rest.split(';').next())
            .filter(|m| m.starts_with("image/"))
            .unwrap_or("image/png");
        (mime, data)
    } else {
        ("image/png", image_data)
    }
}

pub async fn generate_image(api_key: &str, prompt: &str, image_data: &str) -> GeminiResult {
    let (mime_type, base64_data) = extract_mime_and_base64(image_data);
    let endpoint = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image-preview:generateContent";

    let body = json!({
        "contents": [{
            "role": "user",
            "parts": [
                {
                    "inline_data": {
                        "mime_type": mime_type,
                        "data": base64_data,
                    }
                },
                { "text": prompt }
            ]
        }],
        "generationConfig": {
            "responseModalities": ["TEXT", "IMAGE"],
        }
    });

    let response = match client::post(endpoint)
        .timeout(180.seconds())
        .header("x-goog-api-key", api_key)
        .json(body)
        .await
    {
        Ok(resp) => resp,
        Err(_) => return GeminiResult::Rejected("Failed to reach the AI provider.".to_owned()),
    };

    if !response.successful() {
        return GeminiResult::Rejected("Failed to start AI generation.".to_owned());
    }

    let Ok(payload) = response.json::<Value>() else {
        return GeminiResult::BilledFailure(
            "An error occurred while processing the AI result.".to_owned(),
        );
    };

    if let Some(block_reason) = payload["promptFeedback"]["blockReason"].as_str()
        && !block_reason.is_empty()
    {
        return GeminiResult::BilledFailure(
            "This request was blocked by the AI provider's content safety filter. Please try adjusting your prompt or canvas.".to_owned(),
        );
    }

    let finish_reason = payload["candidates"][0]["finishReason"].as_str().unwrap_or("");
    if matches!(
        finish_reason,
        "SAFETY" | "IMAGE_SAFETY" | "PROHIBITED_CONTENT" | "BLOCKLIST" | "RECITATION"
    ) {
        return GeminiResult::BilledFailure(
            "This request was blocked by the AI provider's content safety filter. Please try adjusting your prompt or canvas.".to_owned(),
        );
    }

    let parts = payload["candidates"][0]["content"]["parts"]
        .as_array()
        .cloned()
        .unwrap_or_default();

    let encoded = parts.iter().find_map(|part| {
        part["inlineData"]["data"]
            .as_str()
            .or_else(|| part["inline_data"]["data"].as_str())
    });

    let Some(image_b64) = encoded else {
        return GeminiResult::BilledFailure(
            "Gemini did not return an image (it may have replied with text only). Try rephrasing your prompt as an image edit.".to_owned(),
        );
    };

    match STANDARD.decode(image_b64) {
        Ok(bytes) if !bytes.is_empty() => GeminiResult::ImageBytes(bytes),
        _ => GeminiResult::BilledFailure(
            "An error occurred while processing the AI result.".to_owned(),
        ),
    }
}
