//! A builder for Jupiter Lend Earn, the `jupiter.lend.vault.deposit` and `jupiter.lend.vault.withdraw` implementations
//! of `vault.deposit` and `vault.withdraw`. It builds the instructions that `@sdp/jupiter-lend`
//! builds through `@jup-ag/lend`: `deposit_with_min_amount_out` and `redeem_with_min_amount_out` of
//! the lending program, after an ATA create when the owner has no token account to receive into.
//!
//! - The vault input is the market's `Lending` account. The implementations derive every other account
//!   from the vault and the asset, so the builder needs one round and asks for no accounts.
//! - The builder checks that the vault names the accounts that the implementation derives, and refuses a
//!   precondition that it can read. The lending program checks the rest when the transaction lands.
//! - The ATA create runs only when the account does not exist. The planner refuses an instruction
//!   that names the rent payer and creates no account.
//! - The implementations cover SPL Token assets, because an ATA seed names the token program.

#![cfg_attr(not(feature = "idl-build"), no_std)]

extern crate alloc;

mod instructions;
mod market;
pub mod refusals;
pub mod state;

use anchor_lang::prelude::*;

pub use instructions::*;
pub use market::*;

declare_id!("koLiHYTtLE26sbQgv5P51J3ap6m8GLUUMoKtQgLb1Hw");

/// The lending program of the Jupiter Lend main market, which owns each `Lending` account.
pub const LENDING_PROGRAM: Address = Address::from_str_const("jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9");
/// The liquidity program, which holds the assets of every market.
pub const LIQUIDITY_PROGRAM: Address = Address::from_str_const("jupeiUmn818Jg1ekPURTpr4mFo29p46vygyykFJ3wZC");

#[program]
pub mod jupiter_lend_builder {
    use super::*;

    pub fn build_deposit_v1(ctx: &mut Context<BuildDepositV1>, args: BuildDepositV1Args<'_>) -> Result<()> {
        instructions::build_deposit_v1::handler(ctx, args)
    }

    pub fn build_withdraw_v1(ctx: &mut Context<BuildWithdrawV1>, args: BuildWithdrawV1Args<'_>) -> Result<()> {
        instructions::build_withdraw_v1::handler(ctx, args)
    }
}
