//! The registration against the pool SDK's own nullifier key: the leaf holds only when the
//! nullifier key is the one of the wallet's own derivation signature.

use bunker_testing::{Wallet, field};

use crate::bunker_register;

fn registers(wallet: &Wallet, signed: &[u8], leaf: [u8; 32]) -> bool {
    bunker_register(wallet.public_key(), wallet.sign(signed), field(leaf)).is_ok()
}

#[test]
fn accepts_the_leaf_of_the_wallets_derivation_signature() {
    let alice = Wallet::new(7);
    assert!(registers(&alice, &alice.derivation_message(), alice.leaf()));
}

#[test]
fn refuses_a_signature_of_other_bytes() {
    let alice = Wallet::new(7);
    let mut other = alice.derivation_message();
    other[98] = b'2';
    assert!(!registers(&alice, &other, alice.leaf()));
}

#[test]
fn refuses_another_leaf() {
    let alice = Wallet::new(7);
    assert!(!registers(&alice, &alice.derivation_message(), Wallet::new(8).leaf()));
}

/// Writes the prover's inputs for `xark prove`, the self-test vector of the exported verifier.
#[test]
#[ignore]
fn write_inputs() {
    use bunker_testing::json;

    let alice = Wallet::new(7);
    let inputs = format!(
        r#"{{"owner":{},"derivation":{},"leaf_hash":{}}}"#,
        json::hex(&alice.public_key()),
        json::hex(&alice.sign(&alice.derivation_message())),
        json::field(field(alice.leaf())),
    );
    std::fs::write("target/inputs.json", inputs).unwrap();
}
