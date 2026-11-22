use super::plan::{Payers, PlanRequest};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Deserialize)]
pub(crate) struct ReadRequest {
    pub interface: String,
    pub implementation: String,
    #[serde(default)]
    pub inputs: Map<String, Value>,
    #[serde(default, rename = "allowUnapproved")]
    pub allow_unapproved: bool,
    pub funder: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct LandedRequest {
    pub signature: String,
    pub plan: PreparedPlan,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PreparedPlan {
    pub intents: Vec<PreparedIntent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow_intent: Option<String>,
    #[serde(flatten)]
    pub metadata: Map<String, Value>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct PreparedIntent {
    pub intent: String,
    #[serde(flatten)]
    pub metadata: Map<String, Value>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct VerifyRequest {
    pub message: Option<String>,
    pub transaction: Option<String>,
    pub expected: Option<String>,
    #[serde(default)]
    pub presigned: Vec<Presigned>,
    #[serde(default)]
    pub intents: Vec<KnownIntent>,
    #[serde(default, deserialize_with = "present", skip_serializing_if = "Option::is_none")]
    pub labels: Option<LabelChoice>,
    pub request: Option<PlanRequest>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Presigned {
    pub address: String,
    pub signature: String,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub(crate) enum KnownIntent {
    Base64(String),
    Planned(PreparedIntent),
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub(crate) enum LabelChoice {
    Book(String),
    None(()),
}

fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(deserializer: D) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

#[derive(Deserialize)]
pub(crate) struct MatchesRequest {
    #[serde(default)]
    pub inputs: Map<String, Value>,
    pub payers: Option<Payers>,
    #[serde(default)]
    pub all: bool,
}
