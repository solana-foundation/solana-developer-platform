//! The owner signs readable intent text. The vault PDA holds the funds.
//! Compact execution asks the registry to reconstruct that text and verify the signature.
//! The signed suffix binds the nonce, validity window, rent cap, and optional relay payment.
//! The vault executes the checked instructions. The registry checks the postconditions.

#![cfg_attr(not(feature = "idl-build"), no_std)]

extern crate alloc;

use anchor_lang::prelude::*;

mod compact;
mod error;
mod execution;
mod fee;
mod instructions;
mod policy;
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

    pub fn configure(ctx: &mut Context<Configure>, args: ConfigureArgs) -> Result<()> {
        Configure::handler(ctx, &args)
    }

    pub fn open(ctx: &mut Context<Open>, owner: Address) -> Result<()> {
        Open::handler(ctx, owner)
    }

    pub fn register_wallet(ctx: &mut Context<RegisterWallet>) -> Result<()> {
        RegisterWallet::handler(ctx)
    }

    pub fn execute_compact(ctx: &mut Context<ExecuteCompact>, args: CompactExecuteArgs<'_>) -> Result<()> {
        ExecuteCompact::handler(ctx, &args)
    }

    pub fn execute_compact_with_fee(ctx: &mut Context<ExecuteCompactWithFee>, args: CompactPaidArgs<'_>) -> Result<()> {
        ExecuteCompactWithFee::handler(ctx, &args)
    }
}
