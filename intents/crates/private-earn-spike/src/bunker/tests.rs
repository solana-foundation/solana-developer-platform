//! The client's hashes against the circuits' test vectors, which come from the pool's SDK and the
//! `sol_poseidon` syscall's crate.

use bunker_testing::{field, text_commitment as circuit_commitment, Wallet};
use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer as _;

use super::owner::{derivation_message, BunkerOwner};
use super::witness::{padded_text, text_commitment};

fn owner(seed: u8) -> BunkerOwner {
    let keypair = Keypair::new_from_array([seed; 32]);
    let signature = keypair.sign_message(&derivation_message(&keypair.pubkey()));

    BunkerOwner::new(keypair.pubkey(), signature.into()).unwrap()
}

#[test]
fn the_owner_keys_are_the_circuits() {
    let wallet = Wallet::new(7);
    let owner = owner(7);

    assert_eq!(owner.key(), Address::new_from_array(wallet.public_key()));
    assert_eq!(derivation_message(&owner.key()), wallet.derivation_message());
    assert_eq!(owner.secret_field()[1..], wallet.secret());
    assert_eq!(owner.nullifier_pubkey().unwrap(), wallet.nullifier_pk());
    assert_eq!(owner.mark().unwrap(), wallet.mark());
    assert_eq!(owner.leaf().unwrap(), wallet.leaf());
}

#[test]
fn the_text_commitment_is_the_circuits() {
    for text in ["shield 1 of x", &"long ".repeat(200)] {
        let padded = padded_text(text).unwrap();
        assert_eq!(text_commitment(&padded).unwrap(), field(circuit_commitment(&padded)));
    }
}

#[test]
fn a_text_past_the_large_circuit_is_refused() {
    assert!(padded_text(&"x".repeat(1_225)).is_err());
}
