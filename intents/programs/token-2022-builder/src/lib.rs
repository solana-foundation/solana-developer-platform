//! The builder of `solana.org/token-2022-transfer`. `build_transfer_v1` returns a Token-2022
//! `transferChecked` from the ATA of `from` to the ATA of `to`, with what the mint's extensions need:
//!
//! - The destination ATA, when it does not exist. The rent payer funds it.
//! - A memo before the transfer, when the intent has one. A destination that requires memos and an
//!   intent without one is refused.
//! - The accounts of the transfer hook. They can need `MoreAccounts` rounds (see [`hook`]).
//! - A refusal for each transfer that Token-2022 fails or that SDP does not support (see
//!   [`Refusal`]).
//!
//! A transfer fee needs nothing more. `transferChecked` moves `amount` out of the source, and the
//! destination receives `amount` less the fee, which Token-2022 withholds in the destination.

use anchor_lang::prelude::*;

extern crate alloc;

mod extra_metas;
pub mod hook;
mod instructions;
mod preconditions;
mod refusal;
pub mod token_data;

pub use instructions::*;
pub use refusal::Refusal;

declare_id!("2gMFoKF3p5eB2m72ccjncZH8e5agVYbHBH8A29zDMdBm");

#[program]
pub mod token_2022_builder {
    use super::*;

    pub fn build_transfer_v1(ctx: &mut Context<BuildTransferV1>, args: BuildTransferV1Args<'_>) -> Result<()> {
        instructions::build_transfer_v1::handler(ctx, args)
    }
}
