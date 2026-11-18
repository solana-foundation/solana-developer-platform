//! Builds Kamino vault (kvault) deposits and withdrawals for the `vault.deposit` and `vault.withdraw`
//! interfaces, and reads a position for the `vault.position` read interface, with the layouts and
//! the instruction account lists of `kvault-interface` and `klend-interface`.
//!
//! - The implementation names the vault, the owner, the asset, and the owner's two token accounts. Round 1
//!   reads the vault in place and asks for its reserves with `MoreAccounts`, because the vault holds
//!   a list of up to 25 allocations that the static language cannot read.
//! - Round 2 reads the reserves. Each kvault instruction names every reserve and its lending market,
//!   and the kvault program refreshes them by CPI, so the builder adds no refresh instruction.
//! - A withdrawal draws on the vault's available tokens first, then on the reserves with the most
//!   liquidity that the vault can withdraw, with one kvault `withdraw` for each reserve.
//! - The builder creates an owner's token account only when it does not exist.

#![cfg_attr(not(feature = "idl-build"), no_std)]

extern crate alloc;

use anchor_lang::prelude::*;

mod instructions;
mod kamino;
mod legs;
mod outcome;
mod reserve;
mod vault;

pub use instructions::*;
pub use outcome::Refusal;

declare_id!("LNuhpDaM2bKkoaGPMDJ4aALq8CGKNz2Xq336bo6Tafy");

#[program]
pub mod kamino_builder {
    use super::*;

    pub fn build_deposit_v1(ctx: &mut Context<BuildVaultV1>, args: BuildDepositV1Args<'_>) -> Result<()> {
        instructions::build_deposit_v1::handler(ctx, args)
    }

    pub fn build_withdraw_v1(ctx: &mut Context<BuildVaultV1>, args: BuildWithdrawV1Args<'_>) -> Result<()> {
        instructions::build_withdraw_v1::handler(ctx, args)
    }

    pub fn read_position_v1(ctx: &mut Context<ReadPositionV1>, args: ReadPositionV1Args<'_>) -> Result<()> {
        instructions::read_position_v1::handler(ctx, args)
    }
}
