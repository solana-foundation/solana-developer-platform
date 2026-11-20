//! An intent that a program runs as its PDA (`DESIGN.md`, 4.7). The registry's `check_intent`, or
//! `check_intent_message`, proves that the instructions are what the implementation builds for the
//! intent. The program then runs them in order, and signs only for its PDA. Last,
//! `check_intent_after` checks the postconditions against the guarded accounts' state before the
//! run, which the program reads itself. The bunker and SDP's ring program both run intents so.
//!
//! The accounts are the check's, in its order: six fixed accounts, then the accounts that the
//! instructions name by index, then any account that only the registry reads. The check's data is
//! the registry instruction's data as it is, and the instructions are its last argument.
//!
//! A program gets an [`InnerIntent`] only from [`InnerIntent::as_pda`], which applies the payer
//! rule and the program's [`SignedTextPolicy`]. It runs the instructions only from a
//! [`CheckedIntent`], which only a registry check returns.

#![no_std]

extern crate alloc;

mod check_data;
mod error;
mod intent;
mod recent;
mod signer;

use pinocchio::Address;

pub use error::InnerError;
pub use intent::{CheckedDigest, CheckedIntent, CheckedText, InnerIntent, PdaRentAllowance};
pub use recent::{slot_hash, SLOT_HASHES};
pub use signer::{PdaSigner, RentPolicy, SignedTextPolicy};

pub const REGISTRY: Address = Address::new_from_array(sdp_intents_spec::REGISTRY_PROGRAM.0);

/// The first 8 bytes of the SHA-256 of `name`, as Anchor names an instruction.
pub fn discriminator(name: &[u8]) -> [u8; 8] {
    let digest = solana_sha256_hasher::hash(name).to_bytes();
    let [discriminator, ..] = digest.as_chunks::<8>().0 else { return [0; 8] };

    *discriminator
}
