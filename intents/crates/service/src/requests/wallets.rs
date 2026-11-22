use crate::wallets::Execution;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum CreateWallet {
    Bunker {
        owner: String,
        #[serde(default)]
        execution: Execution,
        payers: Option<WalletPayers>,
    },
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WalletPayers {
    pub fee: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum SettingsRequest {
    #[serde(rename_all = "camelCase")]
    Prepare {
        max_message_age_seconds: u32,
        #[serde(default)]
        execution: Execution,
        payers: Option<WalletPayers>,
    },
    Submit {
        authorization: SettingsAuthorization,
        signature: String,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SettingsAuthorization {
    pub max_message_age_seconds: u32,
    pub issued_at: u64,
    pub expires_at: u64,
    pub nonce: String,
    pub execution: Execution,
    pub payers: Option<WalletPayers>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RelayRequest {
    pub message_bytes: String,
}
