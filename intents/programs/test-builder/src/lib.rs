//! A builder that the tests of the builder library and the planner call. The first round asks for
//! [`EXTRA_ACCOUNT`], as a real builder asks for accounts that depend on data, such as the accounts
//! of a transfer hook. The second round returns a System transfer of `amount` from `from` to `to`.
//! An amount of zero is refused.

use anchor_lang::prelude::*;

mod instructions;

pub use instructions::*;

declare_id!("4nYmBfPS3y66obVLJzRpXZvnj7TjsrLykNj5CWGu4MyS");

/// The account that the first round asks for.
pub const EXTRA_ACCOUNT: Address = Address::from_str_const("DB9QdA21RvPVZzgtB7Pq8n7jDFckv4rc2bRpmegXiQSZ");

#[program]
pub mod test_builder {
    use super::*;

    pub fn build_transfer_v1(ctx: &mut Context<BuildTransferV1>, args: BuildTransferV1Args<'_>) -> Result<()> {
        instructions::transfer::build_transfer(ctx, args)
    }

    /// The rent payer funds an account of the builder at a seed of `from`, when it does not exist
    /// yet, then `from` transfers `amount`. A round asks for that account.
    pub fn build_paid_transfer_v1(ctx: &mut Context<BuildTransferV1>, args: BuildTransferV1Args<'_>) -> Result<()> {
        instructions::transfer::build_paid_transfer(ctx, args)
    }
}
