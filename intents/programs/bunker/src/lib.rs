//! Bunker: a wallet that its owner controls by signing the text of an intent, not a transaction.
//! A wallet such as Solflare shows the text as it is, so the owner reads what the bunker will do.
//!
//! The owner's funds sit at the vault, a PDA that holds no data, so it can send SOL. `execute`
//! takes an Ed25519 instruction right before it, in which the owner signs the text. The registry's
//! `check_intent_digest` checks the intent's instructions and returns the SHA-256 of its part of the
//! text, which can be longer than return data holds. The text must end with the bunker's nonce, the
//! expiry, and a recent slot, and the rest must hash to that digest. The bunker then runs the
//! instructions as the vault, and `check_intent_after` checks the postconditions. Anyone can send the
//! transaction and pay its fees and rent. The vault pays neither.

#![cfg_attr(not(feature = "idl-build"), no_std)]

extern crate alloc;

use anchor_lang::prelude::*;

mod error;
mod execute;
mod open;
mod recent;
mod signed;
mod state;

pub use error::BunkerError;
pub use execute::*;
pub use open::*;
pub use state::{BunkerV1, BUNKER_SEED, VAULT_SEED};

declare_id!("CED9qi4E1YkNpozk6bLnBiVYVNtwwJfXLqD7rN2EGTfe");

#[cfg(feature = "devnet")]
pub const CLUSTER: &str = "devnet";
#[cfg(all(feature = "testnet", not(feature = "devnet")))]
pub const CLUSTER: &str = "testnet";
#[cfg(not(any(feature = "devnet", feature = "testnet")))]
pub const CLUSTER: &str = "mainnet";

#[program]
pub mod bunker {
    use super::*;

    pub fn open(ctx: &mut Context<Open>, owner: Address) -> Result<()> {
        ctx.accounts.open(owner, ctx.bumps.bunker)
    }

    /// `check` is the data of the registry's `check_intent_digest` for the intent. `recent` is the
    /// slot that the text names, which the SlotHashes sysvar must still hold.
    pub fn execute(ctx: &mut Context<Execute>, check: &[u8], recent: u64) -> Result<()> {
        let remaining = ctx.remaining_accounts();

        ctx.accounts.execute(check, recent, &remaining)
    }
}
