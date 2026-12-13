pub mod ai;
pub mod billing;
pub mod images;
pub mod live_strokes;
pub mod paint_layers;
pub mod painting;
pub mod presence;
pub mod sessions;
pub mod social;
pub mod strokes;
pub mod viewer_acks;
pub mod webrtc;

use laravel::http::StatusCode;
use laravel::prelude::*;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessKeys {
    pub guest_key: Option<String>,
    pub edit_key: Option<String>,
}

pub fn extract_keys_from_request(request: &Request) -> (Option<String>, Option<String>) {
    let guest_key = request
        .header("x-guest-key")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let edit_key = request
        .header("x-edit-key")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    (guest_key, edit_key)
}

pub fn parse_json<T: DeserializeOwned>(request: &Request) -> laravel::Result<T> {
    let bytes = request.content().map(|b| b.as_ref()).unwrap_or(&[]);
    serde_json::from_slice(bytes).map_err(|_| laravel::abort(422))
}

pub fn parse_json_or_default<T: DeserializeOwned + Default>(request: &Request) -> T {
    let bytes = request.content().map(|b| b.as_ref()).unwrap_or(&[]);
    if bytes.is_empty() {
        return T::default();
    }
    serde_json::from_slice(bytes).unwrap_or_default()
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(h), Some(l)) = (
                    (bytes[i + 1] as char).to_digit(16),
                    (bytes[i + 2] as char).to_digit(16),
                ) {
                    out.push(((h << 4) | l) as u8);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn query_param_any(request: &Request, names: &[&str]) -> Option<String> {
    let raw = request.uri().query()?;
    for pair in raw.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if names.contains(&k) && !v.is_empty() {
            let decoded = percent_decode(v);
            if !decoded.is_empty() {
                return Some(decoded);
            }
        }
    }
    None
}

pub fn json_response(status: StatusCode, payload: Value) -> Response {
    Response::new(Json(payload))
        .with_status(status)
        .with_header("cache-control", "no-store")
}
