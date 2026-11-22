use sha2::{Digest as _, Sha256};
use spr_client::prover::known_proving_keys;

/// The proving keys of the default ring's confidential transfers, which every spend here proves
/// with. Their names start with this.
const CONFIDENTIAL_KEYS: &str = "transfer_confidential_";

/// The SHA-256 of the confidential transfer keys that this client holds: each key's name, a zero
/// byte, and the key's SHA-256, sorted by name. A shielded recipe's circuit pins it. Keys of other
/// circuits, such as merges and the forester's, can change without changing it.
pub fn proving_key_set() -> [u8; 32] {
    let mut keys: Vec<(&str, [u8; 32])> =
        known_proving_keys().filter(|(name, _)| name.starts_with(CONFIDENTIAL_KEYS)).collect();
    keys.sort_unstable_by_key(|(name, _)| *name);

    keys.iter()
        .fold(Sha256::new(), |hasher, (name, sha256)| {
            hasher.chain_update(name.as_bytes()).chain_update([0]).chain_update(sha256)
        })
        .finalize()
        .into()
}
