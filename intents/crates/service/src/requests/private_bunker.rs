use super::{plan::JsonInteger, wire::Instruction};
use serde::Deserialize;

#[derive(Deserialize)]
pub struct Owner {
    pub owner: String,
    pub derivation: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterRequest {
    #[serde(flatten)]
    pub credentials: Owner,
    pub fee_payer: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareRequest {
    #[serde(flatten)]
    pub credentials: Owner,
    pub fee_payer: String,
    pub action: Action,
}

#[derive(Deserialize)]
pub struct AssetAmount {
    pub mint: String,
    pub amount: JsonInteger,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Action {
    Shield(AssetAmount),
    Transfer {
        #[serde(flatten)]
        asset: AssetAmount,
        recipient: String,
    },
}

impl Action {
    pub fn asset(&self) -> &AssetAmount {
        match self {
            Self::Shield(asset) | Self::Transfer { asset, .. } => asset,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransactionRequest {
    pub fee_payer: String,
    pub call: ProofCall,
    pub proof: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProofCall {
    pub instruction: Instruction,
    pub proof_offset: u64,
}
