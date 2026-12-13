use laravel::auth::social::Provider;
use laravel::db;
use laravel::model::create;
use serde::Serialize;
use serde_json::Value;

use crate::config::services::PolarConfig;
use crate::models::{TokenTransaction, User};

pub const MAX_PROMPT_LENGTH: usize = 2000;
pub const WELCOME_TOKENS: i64 = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenOperationType {
    AiGeneration,
    BackgroundRemoval,
    ImageMerge,
}

impl TokenOperationType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AiGeneration => "ai-generation",
            Self::BackgroundRemoval => "background-removal",
            Self::ImageMerge => "image-merge",
        }
    }

    pub fn cost(self) -> i64 {
        1
    }

    pub fn description(self) -> &'static str {
        match self {
            Self::AiGeneration => "AI image generation",
            Self::BackgroundRemoval => "Background removal",
            Self::ImageMerge => "Image merge operation",
        }
    }

    pub fn operation_key(self, operation_id: &str) -> String {
        format!("{}:{operation_id}", self.as_str())
    }
}

#[derive(Debug, Clone, Copy)]
pub struct TokenPackageDefinition {
    pub key: &'static str,
    pub name: &'static str,
    pub tokens: i64,
    pub amount: i64,
    pub currency: &'static str,
}

pub const TOKEN_PACKAGES: [TokenPackageDefinition; 2] = [
    TokenPackageDefinition {
        key: "50_tokens",
        name: "50 Token Pack",
        tokens: 50,
        amount: 499,
        currency: "usd",
    },
    TokenPackageDefinition {
        key: "125_tokens",
        name: "125 Token Pack",
        tokens: 125,
        amount: 999,
        currency: "usd",
    },
];

#[derive(Debug, Clone)]
pub struct ResolvedTokenPackage {
    pub definition: TokenPackageDefinition,
    pub product_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicTokenPackage {
    pub id: &'static str,
    pub name: &'static str,
    pub tokens: i64,
    pub price: i64,
    pub currency: String,
    pub price_per_token: f64,
}

pub fn get_package_definition(key: &str) -> Option<TokenPackageDefinition> {
    TOKEN_PACKAGES.iter().copied().find(|pkg| pkg.key == key)
}

pub fn resolve_token_package(
    key: &str,
    polar: &PolarConfig,
) -> Result<ResolvedTokenPackage, String> {
    let definition =
        get_package_definition(key).ok_or_else(|| "Unknown token package".to_owned())?;
    let product_id = match key {
        "50_tokens" => polar.product_id_50.as_deref(),
        "125_tokens" => polar.product_id_125.as_deref(),
        _ => None,
    }
    .map(str::trim)
    .filter(|id| !id.is_empty())
    .ok_or_else(|| format!("Polar product ID for {key} is not configured"))?
    .to_owned();

    Ok(ResolvedTokenPackage {
        definition,
        product_id,
    })
}

pub fn public_token_packages() -> Vec<PublicTokenPackage> {
    TOKEN_PACKAGES
        .iter()
        .map(|def| PublicTokenPackage {
            id: def.key,
            name: def.name,
            tokens: def.tokens,
            price: def.amount,
            currency: def.currency.to_uppercase(),
            price_per_token: (def.amount as f64 / 100.0) / def.tokens as f64,
        })
        .collect()
}

pub async fn create_user_with_welcome_tokens(
    name: &str,
    email: &str,
    provider: Option<&Provider>,
    provider_id: Option<&str>,
) -> laravel::Result<User> {
    let name = name.to_owned();
    let email = email.trim().to_ascii_lowercase();
    let provider = provider.cloned();
    let provider_id = provider_id.map(str::to_owned);

    db::transaction(async |_| {
        let user = create!(User {
            name,
            email,
            email_verified_at: laravel::now(),
            provider,
            provider_id,
            tokens: WELCOME_TOKENS,
            lifetime_tokens_used: 0_i64,
        })
        .await?;

        create!(TokenTransaction {
            user_id: user.id,
            operation_key: Some(format!("welcome:{}", user.id)),
            tx_type: "initial",
            amount: WELCOME_TOKENS,
            balance: WELCOME_TOKENS,
            description: "Welcome bonus - 10 free tokens",
        })
        .await?;

        Ok(user)
    })
    .await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DebitOutcome {
    Charged { new_balance: i64 },
    AlreadyCharged { new_balance: i64 },
    InsufficientTokens,
}

/// Idempotently debit the fixed server price for an AI operation.
pub async fn debit_user_for_operation(
    user_id: i64,
    operation_type: TokenOperationType,
    operation_id: &str,
    metadata: Option<Value>,
) -> laravel::Result<DebitOutcome> {
    let op_key = operation_type.operation_key(operation_id);

    db::transaction(async |_| {
        let user = User::find_or_fail(user_id).await?;

        if TokenTransaction::first_where(
            TokenTransaction::user_id.eq(user_id) & TokenTransaction::operation_key.eq(&op_key),
        )
        .await?
        .is_some()
        {
            return Ok(DebitOutcome::AlreadyCharged {
                new_balance: user.tokens,
            });
        }

        let cost = operation_type.cost();
        // Atomic conditional debit prevents concurrent double-spend on Postgres READ COMMITTED
        let affected = db::table("users")
            .filter(db::col("id").eq(user_id) & db::col("tokens").ge(cost))
            .decrement("tokens", cost)
            .await?;

        if affected == 0 {
            return Ok(DebitOutcome::InsufficientTokens);
        }

        db::table("users")
            .filter(db::col("id").eq(user_id))
            .increment("lifetime_tokens_used", cost)
            .await?;

        let updated = User::find_or_fail(user_id).await?;
        let new_balance = updated.tokens;

        create!(TokenTransaction {
            user_id,
            operation_key: Some(op_key),
            tx_type: "usage",
            amount: -cost,
            balance: new_balance,
            description: operation_type.description(),
            metadata,
        })
        .await?;

        Ok(DebitOutcome::Charged { new_balance })
    })
    .await
}

/// Idempotently refund an operation only when a matching usage debit exists.
pub async fn refund_user_for_operation(
    user_id: i64,
    operation_type: TokenOperationType,
    operation_id: &str,
    reason: Option<&str>,
) -> laravel::Result<(i64, bool)> {
    let op_key = operation_type.operation_key(operation_id);
    let refund_key = format!("refund:{op_key}");
    let reason = reason.map(|r| r.chars().take(200).collect::<String>());

    db::transaction(async |_| {
        let user = User::find_or_fail(user_id).await?;

        if TokenTransaction::first_where(
            TokenTransaction::user_id.eq(user_id) & TokenTransaction::operation_key.eq(&refund_key),
        )
        .await?
        .is_some()
        {
            return Ok((user.tokens, false));
        }

        let Some(usage_tx) = TokenTransaction::first_where(
            TokenTransaction::user_id.eq(user_id) & TokenTransaction::operation_key.eq(&op_key),
        )
        .await?
        else {
            return Ok((user.tokens, false));
        };

        if usage_tx.tx_type != "usage" {
            return Ok((user.tokens, false));
        }

        let refund_amount = usage_tx.amount.abs();
        if refund_amount <= 0 {
            return Ok((user.tokens, false));
        }

        db::table("users")
            .filter(db::col("id").eq(user_id))
            .increment("tokens", refund_amount)
            .await?;
        db::table("users")
            .filter(db::col("id").eq(user_id) & db::col("lifetime_tokens_used").ge(refund_amount))
            .decrement("lifetime_tokens_used", refund_amount)
            .await?;

        let updated = User::find_or_fail(user_id).await?;
        let new_balance = updated.tokens;

        let description = match reason {
            Some(r) if !r.is_empty() => format!("Refund: {} ({r})", usage_tx.description),
            _ => format!("Refund: {}", usage_tx.description),
        };

        create!(TokenTransaction {
            user_id,
            operation_key: Some(refund_key),
            tx_type: "refund",
            amount: refund_amount,
            balance: new_balance,
            description,
            metadata: usage_tx.metadata,
        })
        .await?;

        Ok((new_balance, true))
    })
    .await
}
