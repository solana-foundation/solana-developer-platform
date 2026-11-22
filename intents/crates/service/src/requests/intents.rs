use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use super::plan::PlanRequest;
use crate::intents::progress::Progress;
use crate::wallets::{Execution, Wallet};

#[derive(Deserialize)]
pub(crate) struct StartRequest {
    #[serde(default)]
    pub wallet: Option<Wallet>,
    #[serde(default)]
    pub execution: Execution,
    #[serde(flatten)]
    pub plan: PlanRequest,
}

#[derive(Deserialize)]
pub(crate) struct ContinueRequest {
    pub progress: Progress,
    #[serde(default, deserialize_with = "null_strings")]
    pub signatures: Vec<String>,
    pub built: Option<BuiltRequest>,
    #[serde(default)]
    pub stop: bool,
}

#[derive(Deserialize)]
pub(crate) struct BuiltRequest {
    #[serde(default, rename = "nullifierAccounts", deserialize_with = "null_strings")]
    pub nullifier_accounts: Vec<String>,
    #[serde(flatten)]
    pub answer: BuildAnswer,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum BuildAnswer {
    Instructions {
        instructions: Vec<super::wire::Instruction>,
        #[serde(default)]
        outputs: BTreeMap<String, String>,
    },
    Transaction {
        transaction: String,
        #[serde(default)]
        outputs: BTreeMap<String, String>,
    },
}

pub(crate) fn null_strings<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Vec<String>, D::Error> {
    Option::<Vec<String>>::deserialize(deserializer).map(Option::unwrap_or_default)
}
