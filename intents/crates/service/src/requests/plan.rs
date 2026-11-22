use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::ServiceError;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PlanRequest {
    pub spec: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cluster: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payers: Option<Payers>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<PlanOptions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels: Option<String>,
    pub intents: Vec<IntentRequest>,
    // The compiler reports unknown fields with their JSON pointers.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Payers {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fee: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rent: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority_fee_lamports: Option<JsonInteger>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub valid_for_seconds: Option<JsonInteger>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum JsonInteger {
    Number(u64),
    Decimal(String),
}

impl JsonInteger {
    pub fn number(&self) -> Result<u64, ServiceError> {
        match self {
            Self::Number(value) => Ok(*value),
            Self::Decimal(value) => {
                value.parse().map_err(|_| ServiceError::invalid_request("the value must be an unsigned 64-bit integer"))
            }
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct IntentRequest {
    pub interface: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub implementation: Option<String>,
    pub inputs: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<IntentOptions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub witnesses: Option<Vec<WitnessRequest>>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntentOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assertions: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verify_intent: Option<bool>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WitnessRequest {
    #[serde(flatten)]
    pub intent: IntentRequest,
    pub rent_payer: String,
}

impl PlanRequest {
    pub fn value(&self) -> Result<Value, ServiceError> {
        serde_json::to_value(self).map_err(ServiceError::from)
    }
}

impl Default for PlanRequest {
    fn default() -> Self {
        Self {
            spec: "sdp-intents@1.0".to_owned(),
            kind: "plan".to_owned(),
            cluster: None,
            payers: None,
            options: None,
            labels: None,
            intents: Vec::new(),
            extra: Map::new(),
        }
    }
}
