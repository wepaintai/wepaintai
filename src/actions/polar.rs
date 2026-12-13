use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use hmac::{Hmac, Mac};
use laravel::db;
use laravel::http::client;
use laravel::model::{create, update};
use laravel::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::Sha256;
use subtle::ConstantTimeEq;

use crate::actions::tokens::{get_package_definition, resolve_token_package};
use crate::config::services::PolarConfig;
use crate::models::{PolarPurchase, TokenTransaction, User};

type HmacSha256 = Hmac<Sha256>;

const WEBHOOK_TOLERANCE_SECS: i64 = 300;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutResult {
    pub checkout_url: String,
    pub checkout_id: String,
}

#[derive(Debug, Deserialize)]
struct PolarCheckoutResponse {
    id: String,
    checkout_url: Option<String>,
    url: Option<String>,
    amount: i64,
    currency: String,
    product_id: Option<String>,
    external_customer_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PolarCheckoutPayload {
    pub id: String,
    pub status: String,
    pub product_id: Option<String>,
    pub amount: i64,
    pub currency: String,
    pub external_customer_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PurchaseCompletion {
    Credited { new_balance: i64 },
    Duplicate,
    Rejected(&'static str),
}

/// Verify a Standard Webhooks signature (the exact scheme Polar uses):
/// `HMAC-SHA256(base64_decode(secret), "{webhook_id}.{webhook_timestamp}.{raw_body}")`
pub fn verify_polar_webhook_signature(
    raw_body: &str,
    webhook_id: &str,
    webhook_timestamp: &str,
    webhook_signature: &str,
    secret: &str,
) -> Result<(), &'static str> {
    if webhook_id.is_empty() || webhook_timestamp.is_empty() || webhook_signature.is_empty() {
        return Err("Missing webhook verification headers");
    }

    let ts: i64 = webhook_timestamp
        .parse()
        .map_err(|_| "Invalid webhook timestamp")?;
    let now_secs = laravel::now().timestamp().as_second();
    if (now_secs - ts).abs() > WEBHOOK_TOLERANCE_SECS {
        return Err("Webhook timestamp outside tolerance");
    }

    let trimmed = secret.trim();
    if trimmed.is_empty() {
        return Err("Webhook secret not configured");
    }

    // Polar signs Standard Webhooks using the raw UTF-8 bytes of the full
    // `POLAR_WEBHOOK_SECRET` string (prefix included). We verify against those
    // exact bytes first and fall back to base64-decoded `whsec_` bytes for
    // compatibility with generic Standard Webhooks tooling.
    let signed_payload = format!("{webhook_id}.{webhook_timestamp}.{raw_body}");
    let mut candidate_keys: Vec<Vec<u8>> = vec![trimmed.as_bytes().to_vec()];
    if let Some(b64) = trimmed.strip_prefix("whsec_")
        && let Ok(decoded) = STANDARD.decode(b64)
        && !decoded.is_empty()
    {
        candidate_keys.push(decoded);
    }

    let matched = candidate_keys.iter().any(|key_bytes| {
        let Ok(mut mac) = HmacSha256::new_from_slice(key_bytes) else {
            return false;
        };
        mac.update(signed_payload.as_bytes());
        let expected_sig = STANDARD.encode(mac.finalize().into_bytes());
        webhook_signature.split_whitespace().any(|part| {
            part.strip_prefix("v1,").is_some_and(|candidate| {
                candidate.len() == expected_sig.len()
                    && bool::from(candidate.as_bytes().ct_eq(expected_sig.as_bytes()))
            })
        })
    });

    if matched {
        Ok(())
    } else {
        Err("Webhook signature mismatch")
    }
}

pub async fn create_checkout(
    user: &User,
    package_key: &str,
    polar: &PolarConfig,
    app_url: &str,
) -> Result<CheckoutResult, String> {
    let api_key = polar
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Polar API key not configured".to_owned())?;

    let token_package = resolve_token_package(package_key, polar)?;
    let base_url = polar.api_base_url.trim_end_matches('/');
    let clean_app_url = app_url.trim_end_matches('/');
    let external_customer_id = user.id.to_string();

    let response = client::post(format!("{base_url}/v1/checkouts/"))
        .token(api_key)
        .json(json!({
            "products": [token_package.product_id],
            "external_customer_id": external_customer_id,
            "customer_email": user.email,
            "allow_discount_codes": false,
            "success_url": format!("{clean_app_url}?purchase=success&checkout_id={{CHECKOUT_ID}}"),
            "return_url": format!("{clean_app_url}?purchase=cancelled"),
        }))
        .await
        .map_err(|_| "Failed to create checkout session".to_owned())?;

    if !response.successful() {
        return Err("Failed to create checkout session".to_owned());
    }

    let data: PolarCheckoutResponse = response
        .json()
        .map_err(|_| "Polar returned an invalid checkout".to_owned())?;

    let checkout_url = data
        .checkout_url
        .or(data.url)
        .unwrap_or_default();

    if data.id.trim().is_empty()
        || !checkout_url.starts_with("https://")
        || data.product_id.as_deref() != Some(token_package.product_id.as_str())
        || data.amount != token_package.definition.amount
        || data.currency.to_lowercase() != token_package.definition.currency
        || data.external_customer_id.as_deref() != Some(external_customer_id.as_str())
    {
        return Err("Polar returned an invalid checkout".to_owned());
    }

    if PolarPurchase::first_where(PolarPurchase::checkout_id.eq(&data.id))
        .await
        .map_err(|e| e.to_string())?
        .is_some()
    {
        return Err("Checkout already registered".to_owned());
    }

    create!(PolarPurchase {
        user_id: user.id,
        checkout_id: data.id.clone(),
        package_key: token_package.definition.key,
        product_id: token_package.product_id,
        product_name: token_package.definition.name,
        amount: token_package.definition.amount,
        currency: token_package.definition.currency,
        tokens: token_package.definition.tokens,
        status: "pending",
    })
    .await
    .map_err(|e| e.to_string())?;

    Ok(CheckoutResult {
        checkout_url,
        checkout_id: data.id,
    })
}

pub async fn mark_purchase_failed(checkout_id: &str, reason: &str) -> laravel::Result<bool> {
    let Some(mut purchase) =
        PolarPurchase::first_where(PolarPurchase::checkout_id.eq(checkout_id)).await?
    else {
        return Ok(false);
    };

    if purchase.status != "pending" {
        return Ok(false);
    }

    update!(purchase {
        status: "failed",
        failure_reason: Some(reason.to_owned()),
        failed_at: Some(laravel::now()),
    })
    .await?;

    Ok(true)
}

pub async fn validate_and_complete_purchase(
    payload: &PolarCheckoutPayload,
) -> laravel::Result<PurchaseCompletion> {
    let checkout_id = payload.id.clone();
    let status = payload.status.clone();
    let product_id = payload.product_id.clone();
    let amount = payload.amount;
    let currency = payload.currency.clone();
    let external_customer_id = payload.external_customer_id.clone();

    db::transaction(async |_| {
        let Some(mut purchase) =
            PolarPurchase::first_where(PolarPurchase::checkout_id.eq(&checkout_id)).await?
        else {
            return Ok(PurchaseCompletion::Rejected("checkout"));
        };

        if status != "succeeded" {
            return Ok(PurchaseCompletion::Rejected("status"));
        }

        let Some(def) = get_package_definition(&purchase.package_key) else {
            return Ok(PurchaseCompletion::Rejected("package"));
        };

        if purchase.tokens != def.tokens
            || purchase.amount != def.amount
            || purchase.currency.to_lowercase() != def.currency
            || purchase.product_id.trim().is_empty()
        {
            return Ok(PurchaseCompletion::Rejected("package"));
        }

        if product_id.as_deref() != Some(purchase.product_id.as_str()) {
            return Ok(PurchaseCompletion::Rejected("product"));
        }

        if amount != purchase.amount {
            return Ok(PurchaseCompletion::Rejected("amount"));
        }

        if currency.to_lowercase() != purchase.currency.to_lowercase() {
            return Ok(PurchaseCompletion::Rejected("currency"));
        }

        if external_customer_id.as_deref() != Some(purchase.user_id.to_string().as_str()) {
            return Ok(PurchaseCompletion::Rejected("user"));
        }

        if purchase.status == "completed" {
            return Ok(PurchaseCompletion::Duplicate);
        }

        let op_key = format!("polar-purchase:{checkout_id}");
        if TokenTransaction::first_where(
            TokenTransaction::user_id.eq(purchase.user_id)
                & TokenTransaction::operation_key.eq(&op_key),
        )
        .await?
        .is_some()
        {
            update!(purchase {
                status: "completed",
                completed_at: Some(laravel::now()),
                failure_reason: None::<String>,
                failed_at: None::<laravel::time::Timestamp>,
            })
            .await?;
            return Ok(PurchaseCompletion::Duplicate);
        }

        db::table("users")
            .filter(db::col("id").eq(purchase.user_id))
            .increment("tokens", purchase.tokens)
            .await?;
        let user = User::find_or_fail(purchase.user_id).await?;
        let new_balance = user.tokens;

        create!(TokenTransaction {
            user_id: purchase.user_id,
            operation_key: Some(op_key),
            tx_type: "purchase",
            amount: purchase.tokens,
            balance: new_balance,
            description: format!("Purchased {}", def.name),
            metadata: Some(json!({
                "polarCheckoutId": checkout_id,
                "polarProductId": purchase.product_id,
            })),
        })
        .await?;

        update!(purchase {
            status: "completed",
            completed_at: Some(laravel::now()),
            failure_reason: None::<String>,
            failed_at: None::<laravel::time::Timestamp>,
        })
        .await?;

        Ok(PurchaseCompletion::Credited { new_balance })
    })
    .await
}

pub async fn settle_checkout(
    payload: &PolarCheckoutPayload,
    source: &str,
) -> laravel::Result<PurchaseCompletion> {
    match payload.status.as_str() {
        "succeeded" => {
            let outcome = validate_and_complete_purchase(payload).await?;
            if let PurchaseCompletion::Rejected(reason) = outcome {
                tracing::warn!(
                    checkout_id = %payload.id,
                    source,
                    reason,
                    "[POLAR-ALERT] Rejected succeeded checkout"
                );
                mark_purchase_failed(&payload.id, "validation_rejected").await?;
            }
            Ok(outcome)
        }
        "failed" => {
            mark_purchase_failed(&payload.id, "checkout_failed").await?;
            Ok(PurchaseCompletion::Rejected("failed"))
        }
        "expired" => {
            mark_purchase_failed(&payload.id, "checkout_expired").await?;
            Ok(PurchaseCompletion::Rejected("expired"))
        }
        _ => Ok(PurchaseCompletion::Rejected("pending")),
    }
}

pub async fn reconcile_checkout(
    checkout_id: &str,
    polar: &PolarConfig,
    source: &str,
) -> laravel::Result<bool> {
    let Some(api_key) = polar
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(false);
    };

    let base_url = polar.api_base_url.trim_end_matches('/');
    let response = match client::get(format!("{base_url}/v1/checkouts/{checkout_id}"))
        .token(api_key)
        .await
    {
        Ok(resp) => resp,
        Err(_) => return Ok(false),
    };

    if !response.successful() {
        return Ok(false);
    }

    let Ok(data) = response.json::<Value>() else {
        return Ok(false);
    };

    let payload = PolarCheckoutPayload {
        id: data["id"].as_str().unwrap_or(checkout_id).to_owned(),
        status: data["status"].as_str().unwrap_or("open").to_owned(),
        product_id: data["product_id"].as_str().map(str::to_owned),
        amount: data["amount"].as_i64().unwrap_or(0),
        currency: data["currency"].as_str().unwrap_or("").to_owned(),
        external_customer_id: data["external_customer_id"].as_str().map(str::to_owned),
    };

    settle_checkout(&payload, source).await?;
    Ok(true)
}

pub async fn reconcile_pending_purchases(polar: &PolarConfig) -> laravel::Result<usize> {
    let now = laravel::now();
    let stale_cutoff = (now.clone() - 30.minutes()).timestamp();
    let timeout_cutoff = (now - 24.hours()).timestamp();

    let pending = PolarPurchase::query()
        .filter(
            PolarPurchase::status.eq("pending") & PolarPurchase::created_at.lt(stale_cutoff),
        )
        .order_by(PolarPurchase::created_at.asc())
        .limit(25)
        .get()
        .await?;

    let mut processed = 0;
    for purchase in pending {
        let reconciled = reconcile_checkout(&purchase.checkout_id, polar, "reconcile_cron").await?;
        if reconciled {
            processed += 1;
        }
        if purchase.created_at < timeout_cutoff {
            // Only mark failed if still pending after the final Polar check
            if mark_purchase_failed(&purchase.checkout_id, "reconcile_timeout").await?
                && !reconciled
            {
                processed += 1;
            }
        }
    }

    Ok(processed)
}
