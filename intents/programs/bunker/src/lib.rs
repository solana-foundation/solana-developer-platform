//! Bunker: a wallet that its owner controls by signing the text of an intent, not a transaction.
//! A wallet such as Solflare shows the text as it is, so the owner reads what the bunker will do.
//!
//! The owner's funds sit at the vault, a PDA that holds no data, so it can send SOL. `execute`
//! takes the text and the owner's Ed25519 signature of it as arguments, and checks the signature
//! in the program, so the transaction pays for one signature only: the fee payer's. The registry's
//! `check_intent_digest` checks the intent's instructions and returns the SHA-256 of its part of the
//! text, which can be longer than return data holds. The text must end with the bunker's nonce, the
//! expiry, and a recent slot, and the rest must hash to that digest. The bunker then runs the
//! instructions as the vault, and `check_intent_after` checks the postconditions. Anyone can send the
//! transaction and pay its network fees. The vault can pay rent within an owner-signed cap.
//! An optional signed fee reimburses the relay.

#![cfg_attr(not(feature = "idl-build"), no_std)]

extern crate alloc;

use anchor_lang::prelude::*;

mod error;
mod execution;
mod fee;
mod instructions;
mod recent;
mod state;

pub use error::BunkerError;
pub use fee::RelayFeeArgs;
pub use instructions::*;
/// The refusals of the intent that the vault runs, from 7000.
pub use sdp_intents_inner_intent::InnerError;
pub use state::{BunkerV1, WalletLookupV1, BUNKER_SEED, VAULT_SEED, WALLET_LOOKUP_SEED};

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
        Open::handler(ctx, owner)
    }

    pub fn register_wallet(ctx: &mut Context<RegisterWallet>) -> Result<()> {
        RegisterWallet::handler(ctx)
    }

    pub fn execute(ctx: &mut Context<Execute>, args: ExecuteArgs<'_>) -> Result<()> {
        Execute::handler(ctx, &args)
    }

    /// The owner explicitly authorizes an additional SOL or token payment to the relay in the text.
    pub fn execute_with_fee(ctx: &mut Context<ExecuteWithFee>, args: ExecuteWithFeeArgs<'_>) -> Result<()> {
        ExecuteWithFee::handler(ctx, &args)
    }
}
