//! The builder of the registry's administration: approvals, heads, removals, deprecations,
//! authorities, the approval policy, and publishing. Each change names its documents by id, such as
//! `solana.org/bpf-upgrade@1.1.0`. The builder derives each account from the SHA-256 of that text, so
//! the id in the message is the document that the change touches.
//!
//! The builder is its own program, not instructions of the registry. `verify_intent` calls a builder
//! by CPI, and a Squads proposal's builder calls the stated intent's builder under it. A builder in
//! the registry would then run under the registry and the Squads builder, and the runtime refuses that
//! reentry.

use anchor_lang::prelude::*;

extern crate alloc;

mod document_id;
mod instructions;
mod refusal;
mod state;
mod text;

pub use instructions::*;
pub use refusal::Refusal;

declare_id!("CaQ2UT8gvUNEHjGHPoMaeG8unD2ZMUGQDzZWi3mfB1MJ");

#[program]
pub mod registry_builder {
    use super::*;

    pub fn build_approve_v1(ctx: &mut Context<BuildRegistryChangeV1>, args: BuildApprovalV1Args<'_>) -> Result<()> {
        instructions::build_approve_v1::handler(ctx, args)
    }

    pub fn build_unapprove_v1(ctx: &mut Context<BuildRegistryChangeV1>, args: BuildApprovalV1Args<'_>) -> Result<()> {
        instructions::build_unapprove_v1::handler(ctx, args)
    }

    pub fn build_set_head_v1(
        ctx: &mut Context<BuildRegistryChangeV1>,
        args: BuildVersionChangeV1Args<'_>,
    ) -> Result<()> {
        instructions::build_set_head_v1::handler(ctx, args)
    }

    pub fn build_remove_v1(ctx: &mut Context<BuildRegistryChangeV1>, args: BuildVersionChangeV1Args<'_>) -> Result<()> {
        instructions::build_remove_v1::handler(ctx, args)
    }

    pub fn build_set_deprecation_v1(
        ctx: &mut Context<BuildRegistryChangeV1>,
        args: BuildSetDeprecationV1Args<'_>,
    ) -> Result<()> {
        instructions::build_set_deprecation_v1::handler(ctx, args)
    }

    pub fn build_set_authority_v1(
        ctx: &mut Context<BuildRegistryChangeV1>,
        args: BuildSetAuthorityV1Args<'_>,
    ) -> Result<()> {
        instructions::build_set_authority_v1::handler(ctx, args)
    }

    pub fn build_set_approval_policy_v1(
        ctx: &mut Context<BuildRegistryChangeV1>,
        args: BuildSetApprovalPolicyV1Args<'_>,
    ) -> Result<()> {
        instructions::build_set_approval_policy_v1::handler(ctx, args)
    }

    pub fn build_publish_v1(ctx: &mut Context<BuildPublishV1>, args: BuildPublishV1Args<'_>) -> Result<()> {
        instructions::build_publish_v1::handler(ctx, args)
    }
}
