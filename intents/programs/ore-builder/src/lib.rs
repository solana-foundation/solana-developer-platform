//! Builds ORE deploys for the `ore.com/ore-deploy` implementation of `ore.com/miner.deploy`, with
//! the instruction layouts of ORE at commit 48c203bd75db3cc45105ec29d8f8db719e5a2263. Builds ORE
//! Stake deposits for `ore.com/ore-stake-deposit`, with the layouts of ORE Stake at commit
//! 7628af733d9338e9560b353ef731a66efe9db3c8.
//!
//! - ORE refuses a deploy from a miner that did not checkpoint its last round. The builder adds the
//!   checkpoint first when the miner exists and played an earlier round that it did not checkpoint.
//! - The implementation derives the current round from the board. The builder derives the last
//!   round from the miner, because a new owner has no miner to read.
//! - ORE charges the owner for a new miner account and for the checkpoint fee. The builder counts
//!   both in the spend that it compares with `maxSpend`.

#![cfg_attr(not(feature = "idl-build"), no_std)]

extern crate alloc;

mod deploy;
pub mod refusals;
mod stake;
pub mod state;

use anchor_lang::prelude::*;
use sdp_intents_builder::Build;

pub use deploy::Deploy;

declare_id!("7FDpNbtErVsSsugrLBTuphDDU1WWeN2FeTZqVijr5yUR");

pub const ORE_PROGRAM: Address = Address::from_str_const("oreV3EG1i9BEgiAJ8b177Z2S2rMarzak4NMv1kULvWv");
pub const BOARD: Address = Address::from_str_const("BrcSxdp1nXFzou1YyDnQJcPNBNHgoypZmTsyKBSLLXzi");
pub const CONFIG: Address = Address::from_str_const("9c9X7aDRAF41faiDs94ELjT19UrGnn72wBW9hPsS4Awy");
pub const TREASURY: Address = Address::from_str_const("45db2FSR4mcXdSVVZbKbwojU6uYDpMyhpEi7cC8nHaWG");
/// The entropy variable of the board. ORE checks it only on the first deploy of a round.
pub const ENTROPY_VAR: Address = Address::from_str_const("BWCaDY96Xe4WkFq1M7UiCCRcChsJ3p51L5KrGzhxgm2E");
pub const ENTROPY_PROGRAM: Address = Address::from_str_const("3jSkUuYBoJzQPMEzTvkDFXCZUBksPamrVhrnHR9igu2X");

pub const STAKE_PROGRAM: Address = Address::from_str_const("stakecNP3FpiExZPCgZfqRgumVzi6dNqnfrjwXyTgeH");
pub const ORE_MINT: Address = Address::from_str_const("oreoU2P8bN6jkk3jbaiVxYnG1dCXcYxwhwyK9jSybcp");
pub const STAKE_TREASURY: Address = Address::from_str_const("F3ajpARUkbMnYsrbAmgnsjyp991DVbGYRzfaVXy1Dfvu");
pub const STAKE_VESTING: Address = Address::from_str_const("8dPF5obsJxPsZeecAFqJbSWPEw9FkR1XGyRSJbry8B21");

#[program]
pub mod ore_builder {
    use super::*;

    pub fn build_deploy_v1(
        ctx: &mut Context<BuildDeployV1>,
        amount: u64,
        squares: &[u8],
        max_spend: u64,
        bumps: &[u8],
    ) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let build = Build::new(ctx.program_id, <BuildDeployV1 as TryAccounts>::HEADER_SIZE, &remaining, bumps)?;

        deploy::build(&ctx.accounts, build, &Deploy { amount, squares, max_spend })
    }

    pub fn build_stake_deposit_v1(ctx: &mut Context<BuildStakeDepositV1>, amount: u64, bumps: &[u8]) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let build = Build::new(ctx.program_id, <BuildStakeDepositV1 as TryAccounts>::HEADER_SIZE, &remaining, bumps)?;

        stake::build_deposit(&ctx.accounts, build, amount)
    }
}

/// The accounts of the implementation, in its order.
#[derive(Accounts)]
pub struct BuildDeployV1 {
    pub owner: UncheckedAccount,
    pub board: UncheckedAccount,
    pub miner: UncheckedAccount,
    pub automation: UncheckedAccount,
    /// The round of the board, which the implementation derives from the board's round id.
    pub round: UncheckedAccount,
}

/// The accounts of `ore.com/ore-stake-deposit`, in its order.
#[derive(Accounts)]
pub struct BuildStakeDepositV1 {
    pub owner: UncheckedAccount,
    pub owner_ore: UncheckedAccount,
    pub stake: UncheckedAccount,
    pub stake_ore: UncheckedAccount,
}
