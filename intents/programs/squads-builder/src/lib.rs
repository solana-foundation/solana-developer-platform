//! The builder of the Squads v4 implementations of `solana.org/multisig.*` (`DESIGN.md`, 4.7). Each
//! returns the Squads v4 instructions of one action of `member`: a proposal of a stated intent
//! (`instructions/build_propose_v1.rs`), or a vote on a stored transaction (`instructions/vote.rs`).
//! The implementation derives the transaction and the proposal from the multisig and the index, so
//! the builder only reads them, and it refuses an action that Squads would refuse.
//!
//! A proposal stores a check before the intent's instructions (`instructions/verify_intent_v1.rs`),
//! which Squads runs when it executes the transaction.

use anchor_lang::prelude::*;

extern crate alloc;

mod checks_output;
mod compile;
mod config;
mod error;
mod flow;
mod instructions;
mod message;
mod refusal;
mod segments;
mod squads;
mod stated_build;
mod stated_intent;
mod view_chain;

pub use error::VerifyError;
pub use instructions::*;
pub use refusal::Refusal;
pub use squads::SQUADS;

use crate::instructions::vote::Vote;

declare_id!("Fyd2Z6C4cPo2MehvavrEVwfn5tAEmRHrbvv7mc8LmoWC");

#[program]
pub mod squads_builder {
    use super::*;

    pub fn build_propose_v1(ctx: &mut Context<BuildProposeV1>, args: BuildProposeV1Args<'_>) -> Result<()> {
        instructions::build_propose_v1::handler(ctx, args)
    }

    pub fn build_approve_v1(ctx: &mut Context<BuildVoteV1>, args: BuildVoteV1Args<'_>) -> Result<()> {
        instructions::vote::handler(ctx, Vote::ApproveTransaction, args)
    }

    pub fn build_execute_v1(ctx: &mut Context<BuildVoteV1>, args: BuildVoteV1Args<'_>) -> Result<()> {
        instructions::vote::handler(ctx, Vote::ExecuteTransaction, args)
    }

    pub fn build_approve_config_v1(ctx: &mut Context<BuildVoteV1>, args: BuildVoteV1Args<'_>) -> Result<()> {
        instructions::vote::handler(ctx, Vote::ApproveConfig, args)
    }

    pub fn verify_intent_v1(ctx: &mut Context<VerifyIntentV1>, args: VerifyIntentV1Args<'_>) -> Result<()> {
        instructions::verify_intent_v1::handler(ctx, args)
    }

    pub fn build_execute_config_v1(ctx: &mut Context<BuildVoteV1>, args: BuildVoteV1Args<'_>) -> Result<()> {
        instructions::vote::handler(ctx, Vote::ExecuteConfig, args)
    }
}
