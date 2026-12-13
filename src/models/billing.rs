use laravel::model::model;
use laravel::time::Timestamp;
use serde::Serialize;
use serde_json::Value;

#[model]
pub struct TokenTransaction {
    pub id: i64,
    pub user_id: i64,
    pub operation_key: Option<String>,
    pub tx_type: String,
    pub amount: i64,
    pub balance: i64,
    pub description: String,
    pub metadata: Option<Value>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[model]
pub struct PolarPurchase {
    pub id: i64,
    pub user_id: i64,
    pub checkout_id: String,
    pub package_key: String,
    pub product_id: String,
    pub product_name: String,
    pub amount: i64,
    pub currency: String,
    pub tokens: i64,
    pub status: String,
    pub completed_at: Option<Timestamp>,
    pub failure_reason: Option<String>,
    pub failed_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenTransactionDto {
    #[serde(rename = "_id")]
    pub id: String,
    pub user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation_key: Option<String>,
    #[serde(rename = "type")]
    pub tx_type: String,
    pub amount: i64,
    pub balance: i64,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    pub created_at: i64,
}

impl TokenTransaction {
    pub fn to_dto(&self) -> TokenTransactionDto {
        TokenTransactionDto {
            id: self.id.to_string(),
            user_id: self.user_id.to_string(),
            operation_key: self.operation_key.clone(),
            tx_type: self.tx_type.clone(),
            amount: self.amount,
            balance: self.balance,
            description: self.description.clone(),
            metadata: self.metadata.clone(),
            created_at: self.created_at.as_millisecond(),
        }
    }
}
