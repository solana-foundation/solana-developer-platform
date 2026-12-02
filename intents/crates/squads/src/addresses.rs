use sdp_intents_spec::Address;

use crate::SQUADS_PROGRAM;
pub fn vault_address(multisig: &Address) -> Result<Address, String> {
    find(&[b"multisig", &multisig.0, b"vault", &[0]])
}

pub fn multisig_address(create_key: &Address) -> Result<Address, String> {
    find(&[b"multisig", b"multisig", &create_key.0])
}

pub fn program_config_address() -> Result<Address, String> {
    find(&[b"multisig", b"program_config"])
}

pub fn transaction_address(multisig: &Address, index: u64) -> Result<Address, String> {
    find(&[b"multisig", &multisig.0, b"transaction", &index.to_le_bytes()])
}

pub fn proposal_address(multisig: &Address, index: u64) -> Result<Address, String> {
    find(&[b"multisig", &multisig.0, b"transaction", &index.to_le_bytes(), b"proposal"])
}

/// The ephemeral signer at `index` of the transaction at `transaction`. Squads signs for it only
/// while it executes that transaction.
pub fn ephemeral_signer_address(transaction: &Address, index: u8) -> Result<Address, String> {
    find(&[b"multisig", &transaction.0, b"ephemeral_signer", &[index]])
}

fn find(seeds: &[&[u8]]) -> Result<Address, String> {
    sdp_intents_registry_client::find_program_address(seeds, &SQUADS_PROGRAM).map_err(|error| error.to_string())
}
