use sdp_intents_spec::Address;

use crate::{TRANSACTION_INDEX_OFFSET, TREASURY_OFFSET};
/// The multisig's last transaction index. The next vault transaction takes the index after it.
pub fn transaction_index(multisig_data: &[u8]) -> Result<u64, String> {
    let bytes = multisig_data.get(TRANSACTION_INDEX_OFFSET..).and_then(|rest| rest.first_chunk::<8>());

    bytes.map(|bytes| u64::from_le_bytes(*bytes)).ok_or_else(|| "the account is not a Squads multisig".into())
}

pub fn treasury(program_config_data: &[u8]) -> Result<Address, String> {
    let bytes = program_config_data.get(TREASURY_OFFSET..).and_then(|rest| rest.first_chunk::<32>());

    bytes.map(|bytes| Address(*bytes)).ok_or_else(|| "the account is not the Squads program config".into())
}
