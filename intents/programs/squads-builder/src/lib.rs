//! The builder of the Squads v4 implementations of `solana.org/multisig.*` (`DESIGN.md`, 4.7). Each
//! returns the Squads v4 instructions of one action of `member`: a proposal of a stated intent
//! (`proposal.rs`), or a vote on a stored transaction (`vote.rs`). The implementation derives the
//! transaction and the proposal from the multisig and the index, so the builder only reads them, and
//! it refuses an action that Squads would refuse.

use anchor_lang::prelude::*;
use sdp_intents_builder::Build;

extern crate alloc;

mod config;
mod flow;
mod message;
mod proposal;
mod propose;
mod refusal;
mod squads;
mod stated_build;
mod vote;

pub use refusal::Refusal;
pub use squads::SQUADS;

use crate::proposal::Proposed;
use crate::refusal::Stop;
use crate::vote::Vote;

declare_id!("Fyd2Z6C4cPo2MehvavrEVwfn5tAEmRHrbvv7mc8LmoWC");

/// `proposal_approve` with no memo.
pub(crate) const PROPOSAL_APPROVE: [u8; 9] = [0x90, 0x25, 0xa4, 0x88, 0xbc, 0xd8, 0x2a, 0xf8, 0];
pub(crate) const VAULT_TRANSACTION_EXECUTE: [u8; 8] = [0xc2, 0x08, 0xa1, 0x57, 0x99, 0xa4, 0x19, 0xab];
pub(crate) const VAULT_TRANSACTION_CREATE: [u8; 8] = [0x30, 0xfa, 0x4e, 0xa8, 0xd0, 0xe2, 0xda, 0xd3];
pub(crate) const PROPOSAL_CREATE: [u8; 8] = [0xdc, 0x3c, 0x49, 0xe0, 0x1e, 0x6c, 0x4f, 0x9f];
pub(crate) const CONFIG_TRANSACTION_EXECUTE: [u8; 8] = [0x72, 0x92, 0xf4, 0xbd, 0xfc, 0x8c, 0x24, 0x28];
pub(crate) const SYSTEM_PROGRAM: Address = Address::new_from_array([0; 32]);

#[program]
pub mod squads_builder {
    use super::*;

    /// `intent` is the stated intent's document, which names the interface and the implementation
    /// in the version accounts. `stated_build` is the planner's build of a program recipe.
    pub fn build_propose_v1(
        ctx: &mut Context<BuildProposeV1>,
        transaction_index: u64,
        intent: &[u8],
        stated_build: &[u8],
        bumps: &[u8],
    ) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let mut build = Build::new(ctx.program_id, <BuildProposeV1 as TryAccounts>::HEADER_SIZE, &remaining, bumps)?;
        let proposal =
            Proposed { accounts: &ctx.accounts, remaining: &remaining, transaction_index, intent, stated_build };

        finish(proposal.build(&mut build), build)
    }

    pub fn build_approve_v1(ctx: &mut Context<BuildVoteV1>, transaction_index: u64, bumps: &[u8]) -> Result<()> {
        vote(ctx, Vote::ApproveTransaction, transaction_index, bumps)
    }

    pub fn build_execute_v1(ctx: &mut Context<BuildVoteV1>, transaction_index: u64, bumps: &[u8]) -> Result<()> {
        vote(ctx, Vote::ExecuteTransaction, transaction_index, bumps)
    }

    pub fn build_approve_config_v1(ctx: &mut Context<BuildVoteV1>, transaction_index: u64, bumps: &[u8]) -> Result<()> {
        vote(ctx, Vote::ApproveConfig, transaction_index, bumps)
    }

    pub fn build_execute_config_v1(ctx: &mut Context<BuildVoteV1>, transaction_index: u64, bumps: &[u8]) -> Result<()> {
        vote(ctx, Vote::ExecuteConfig, transaction_index, bumps)
    }
}

/// The accounts of an approval and an execution.
#[derive(Accounts)]
pub struct BuildVoteV1 {
    pub multisig: UncheckedAccount,
    pub member: UncheckedAccount,
    pub transaction: UncheckedAccount,
    pub proposal: UncheckedAccount,
}

/// The accounts of a proposal: the vote's, then the stated intent's interface and implementation
/// in the registry's version accounts. The intent's own accounts come in `MoreAccounts` rounds.
#[derive(Accounts)]
pub struct BuildProposeV1 {
    pub multisig: UncheckedAccount,
    pub member: UncheckedAccount,
    pub transaction: UncheckedAccount,
    pub proposal: UncheckedAccount,
    pub interface: UncheckedAccount,
    pub implementation: UncheckedAccount,
}

fn vote(ctx: &mut Context<BuildVoteV1>, vote: Vote, transaction_index: u64, bumps: &[u8]) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let mut build = Build::new(ctx.program_id, <BuildVoteV1 as TryAccounts>::HEADER_SIZE, &remaining, bumps)?;

    finish(vote.build(&mut build, &ctx.accounts, transaction_index), build)
}

fn finish(built: core::result::Result<(), Stop>, build: Build<'_>) -> Result<()> {
    match built {
        Ok(()) => Ok(build.finish()?),
        Err(Stop::Refused(refusal)) => Ok(build.refuse(refusal.code(), refusal.message())?),
        Err(Stop::Failed(error)) => Err(error),
    }
}
