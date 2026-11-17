//! The bundled proofs of the exported verifiers, made from the circuits' test vectors.

extern crate std;

use std::format;
use std::string::String;
use std::vec::Vec;

use super::*;

const SMALL: &[u8] = b"deposit 100 of EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v from 7Bnvxty4UvuJbUzn7FsBkJu2KEUiqwTQNwndhZcRbS3t into Kamino vault HDsayqAsDWy3QvANGqh2yNraqcD8Fnjgh73Mhb3WRS5E for at least 99.99 of 7D8C5pDFxug58L9zkwK7bCiDg4kD4AygzbcZUmf5usHS || solana.org/kamino-deposit@1.0.0 | checked onchain: instructions and guarantees || bunker private on mainnet | expires 2026-11-17T12:00:00Z";

fn large() -> Vec<u8> {
    let part = "send 1 of EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v to kd8NBSXPbjV736DSGJtVJ9o8wXNnogNWQdjqrQZvQfn";
    let texts: Vec<String> = (0..11).map(|i| format!("{i}: {part}")).collect();

    texts.join(" || ").into_bytes()
}

/// The bundled proof's public inputs, each big-endian.
fn inputs<const N: usize>(bytes: &[u8]) -> [[u8; 32]; N] {
    let fields = bytes.as_chunks::<32>().0;

    core::array::from_fn(|i| {
        let mut field = fields[i];
        field.reverse();
        field
    })
}

fn check(text: &[u8], proof: &[u8; 256], public: &[u8]) -> Result<(), ProofError> {
    let [_, private_tx_hash, users_root, identity, recovery_hash, recipient_owner_hash] = inputs::<6>(public);
    let statement = SpendStatement {
        text,
        private_tx_hash: &private_tx_hash,
        users_root: &users_root,
        identity: &identity,
        recovery_hash: &recovery_hash,
        recipient_owner_hash: &recipient_owner_hash,
    };

    verify_spend(&statement, proof)
}

const SMALL_PROOF: &[u8; 256] = include_bytes!("../../../circuits/bunker-spend-small/verifier/proof.solana.bin");
const SMALL_PUBLIC: &[u8] = include_bytes!("../../../circuits/bunker-spend-small/verifier/public_inputs.solana.bin");
const LARGE_PROOF: &[u8; 256] = include_bytes!("../../../circuits/bunker-spend-large/verifier/proof.solana.bin");
const LARGE_PUBLIC: &[u8] = include_bytes!("../../../circuits/bunker-spend-large/verifier/public_inputs.solana.bin");
const REGISTER_PROOF: &[u8; 256] = include_bytes!("../../../circuits/bunker-register/verifier/proof.solana.bin");
const REGISTER_PUBLIC: &[u8] = include_bytes!("../../../circuits/bunker-register/verifier/public_inputs.solana.bin");

#[test]
fn the_text_commitments_are_the_circuits() {
    let mut small = inputs::<6>(SMALL_PUBLIC)[0];
    small.reverse();
    assert_eq!(text_commitment(SMALL), Ok(small));
    let mut large_commitment = inputs::<6>(LARGE_PUBLIC)[0];
    large_commitment.reverse();
    assert_eq!(text_commitment(&large()), Ok(large_commitment));
}

#[test]
fn the_identity_is_the_pools() {
    let [_, _, _, identity, _, _] = inputs::<6>(SMALL_PUBLIC);
    assert_eq!(super::identity(&[9; 32]), Ok(identity));
}

#[test]
fn a_spend_proof_holds_for_its_statement_only() {
    assert_eq!(check(SMALL, SMALL_PROOF, SMALL_PUBLIC), Ok(()));
    assert_eq!(check(&large(), LARGE_PROOF, LARGE_PUBLIC), Ok(()));

    let mut other = SMALL.to_vec();
    other[8] = b'9';
    assert_eq!(check(&other, SMALL_PROOF, SMALL_PUBLIC), Err(ProofError::Refused));

    let mut public = SMALL_PUBLIC.to_vec();
    public[32] ^= 1;
    assert_eq!(check(SMALL, SMALL_PROOF, &public), Err(ProofError::Refused));
}

#[test]
fn a_registration_proof_holds_for_its_leaf_only() {
    let [leaf] = inputs::<1>(REGISTER_PUBLIC);
    assert_eq!(verify_registration(&leaf, REGISTER_PROOF), Ok(()));

    let mut other = leaf;
    other[31] ^= 1;
    assert_eq!(verify_registration(&other, REGISTER_PROOF), Err(ProofError::Refused));
}

#[test]
fn a_text_longer_than_the_large_circuit_signs_fails() {
    assert_eq!(text_commitment(&[b'a'; LARGE_TEXT + 1]), Err(ProofError::TextTooLong));
    assert!(text_commitment(&[b'a'; LARGE_TEXT]).is_ok());
}
