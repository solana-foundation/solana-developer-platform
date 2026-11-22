use super::*;
/// The engine names the pool's funder slot by this address.
#[test]
fn the_engine_names_the_pool() {
    assert_eq!(sdp_intents_engine::payers::PRIVACY_RINGS_POOL.0, pool_program().to_bytes());
}

/// The `circuit` that `intents/definitions` pins for Privacy Rings. A new key set changes it, and
/// each shielded implementation then needs a new version.
const DEFINITIONS_KEY_SET: &str = "e19699018bbf0b7bf1f5b42ea2944498a981c119400a7c4b53d0884460136cbe";

#[test]
fn the_definitions_pin_this_key_set() {
    let digest: String = proving_key_set().iter().map(|byte| format!("{byte:02x}")).collect();

    assert_eq!(digest, DEFINITIONS_KEY_SET);
}
