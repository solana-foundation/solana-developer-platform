use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Instruction {
    pub program_address: String,
    pub accounts: Vec<AccountMeta>,
    pub data: String,
}

#[derive(Deserialize, Serialize)]
pub struct AccountMeta {
    pub address: String,
    pub role: u8,
}
