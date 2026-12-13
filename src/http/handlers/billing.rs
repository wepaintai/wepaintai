use laravel::auth::Auth;
use laravel::config::Section;
use laravel::http::StatusCode;
use laravel::prelude::*;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::polar::{
    self, PolarCheckoutPayload, reconcile_checkout, settle_checkout, verify_polar_webhook_signature,
};
use crate::actions::tokens::public_token_packages;
use crate::config::services::PolarConfig;
use crate::http::handlers::{json_response, parse_json};
use crate::models::{TokenTransaction, User};

#[laravel::query]
pub struct HistoryQuery {
    pub limit: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateCheckoutBody {
    pub package_key: String,
}

pub async fn balance(auth: Auth<User>) -> laravel::Result<Json<Value>> {
    let Some(user) = auth.user().await? else {
        return Ok(Json(json!(null)));
    };
    Ok(Json(json!({
        "tokens": user.tokens,
        "lifetimeUsed": user.lifetime_tokens_used,
    })))
}

pub async fn history(
    Query(query): Query<HistoryQuery>,
    auth: Auth<User>,
) -> laravel::Result<Json<Value>> {
    let Some(user) = auth.user().await? else {
        return Ok(Json(json!([])));
    };
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    let rows = TokenTransaction::query()
        .filter(TokenTransaction::user_id.eq(user.id))
        .order_by(TokenTransaction::created_at.desc())
        .limit(limit)
        .get()
        .await?;

    let dtos: Vec<_> = rows.iter().map(TokenTransaction::to_dto).collect();
    Ok(Json(json!(dtos)))
}

pub async fn packages() -> Json<Value> {
    Json(serde_json::to_value(public_token_packages()).unwrap_or_else(|_| json!([])))
}

pub async fn create_checkout(
    Authenticated(user): Authenticated<User>,
    polar_config: Section<PolarConfig>,
    request: Request,
) -> laravel::Result<Response> {
    let body: CreateCheckoutBody = parse_json(&request)?;
    let app_url = laravel::config().app.url.clone();

    match polar::create_checkout(&user, &body.package_key, &polar_config, &app_url).await {
        Ok(result) => Ok(Response::new(Json(result))),
        Err(message) => Ok(json_response(
            StatusCode::UNPROCESSABLE_ENTITY,
            json!({ "error": message }),
        )),
    }
}

/// `POST /api/webhooks/polar` — Standard Webhooks HMAC-SHA256 verified webhook
/// handler for `checkout.updated`, `checkout.expired`, and `order.paid`.
pub async fn polar_webhook(
    polar_config: Section<PolarConfig>,
    request: Request,
) -> laravel::Result<Response> {
    let Some(secret) = polar_config
        .webhook_secret
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    else {
        return Ok(Response::new("Unauthorized").with_status(StatusCode::UNAUTHORIZED));
    };

    let Some(raw_bytes) = request.content() else {
        return Ok(Response::new("Bad Request").with_status(StatusCode::BAD_REQUEST));
    };
    let Ok(raw_body) = std::str::from_utf8(raw_bytes) else {
        return Ok(Response::new("Bad Request").with_status(StatusCode::BAD_REQUEST));
    };

    let webhook_id = request.header("webhook-id").unwrap_or("");
    let webhook_timestamp = request.header("webhook-timestamp").unwrap_or("");
    let webhook_signature = request.header("webhook-signature").unwrap_or("");

    if verify_polar_webhook_signature(
        raw_body,
        webhook_id,
        webhook_timestamp,
        webhook_signature,
        secret,
    )
    .is_err()
    {
        return Ok(Response::new("Unauthorized").with_status(StatusCode::UNAUTHORIZED));
    }

    let Ok(event) = serde_json::from_str::<Value>(raw_body) else {
        return Ok(Response::new("Bad Request").with_status(StatusCode::BAD_REQUEST));
    };

    let Some(event_type) = event["type"].as_str() else {
        return Ok(Response::new("Bad Request").with_status(StatusCode::BAD_REQUEST));
    };
    let data = &event["data"];

    match event_type {
        "checkout.updated" | "checkout.expired" => {
            let Some(id) = data["id"].as_str().filter(|s| !s.is_empty()) else {
                return Ok(Response::new("Bad Request").with_status(StatusCode::BAD_REQUEST));
            };
            let raw_status = data["status"].as_str().unwrap_or("");
            let status = if event_type == "checkout.expired" && raw_status != "succeeded" {
                "expired".to_owned()
            } else {
                raw_status.to_owned()
            };

            let payload = PolarCheckoutPayload {
                id: id.to_owned(),
                status,
                product_id: data["product_id"]
                    .as_str()
                    .or_else(|| data["productId"].as_str())
                    .map(str::to_owned),
                amount: data["amount"].as_i64().unwrap_or(0),
                currency: data["currency"].as_str().unwrap_or("").to_owned(),
                external_customer_id: data["external_customer_id"]
                    .as_str()
                    .or_else(|| data["externalCustomerId"].as_str())
                    .map(str::to_owned),
            };

            settle_checkout(&payload, event_type).await?;
            Ok(Response::new("OK").with_status(StatusCode::OK))
        }
        "order.paid" => {
            let paid = data["paid"].as_bool().unwrap_or(false);
            let billing_reason = data["billing_reason"]
                .as_str()
                .or_else(|| data["billingReason"].as_str())
                .unwrap_or("");
            let checkout_id = data["checkout_id"]
                .as_str()
                .or_else(|| data["checkoutId"].as_str());

            if !paid || billing_reason != "purchase" {
                return Ok(Response::new("OK").with_status(StatusCode::OK));
            }
            let Some(checkout_id) = checkout_id.filter(|s| !s.is_empty()) else {
                return Ok(Response::new("OK").with_status(StatusCode::OK));
            };

            if !reconcile_checkout(checkout_id, &polar_config, "order.paid").await? {
                return Ok(
                    Response::new("Service Unavailable")
                        .with_status(StatusCode::SERVICE_UNAVAILABLE),
                );
            }
            Ok(Response::new("OK").with_status(StatusCode::OK))
        }
        _ => Ok(Response::new("OK").with_status(StatusCode::OK)),
    }
}
