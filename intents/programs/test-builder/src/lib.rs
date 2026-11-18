//! A builder that the tests of the builder library and the planner call. The first round asks for
//! [`EXTRA_ACCOUNT`], as a real builder asks for accounts that depend on data, such as the accounts
//! of a transfer hook. The second round returns a System transfer of `amount` from `from` to `to`.
//! An amount of zero is refused.

use anchor_lang::prelude::*;
use sdp_intents_builder::{Build, Meta};

declare_id!("4nYmBfPS3y66obVLJzRpXZvnj7TjsrLykNj5CWGu4MyS");

/// The account that the first round asks for.
pub const EXTRA_ACCOUNT: Address = Address::from_str_const("DB9QdA21RvPVZzgtB7Pq8n7jDFckv4rc2bRpmegXiQSZ");

const SYSTEM_TRANSFER: u32 = 2;

#[program]
pub mod test_builder {
    use super::*;

    pub fn build_transfer_v1(ctx: &mut Context<BuildTransferV1>, amount: u64, bumps: &[u8]) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let mut build = Build::new(ctx.program_id, <BuildTransferV1 as TryAccounts>::HEADER_SIZE, &remaining, bumps)?;

        if amount == 0 {
            return Ok(build.refuse("zeroAmount", "the amount is zero")?);
        }

        let Some(_extra) = build.require_accounts(&[EXTRA_ACCOUNT])? else {
            return Ok(build.finish()?);
        };

        let accounts = [Meta::writable_signer(ctx.accounts.from.address()), Meta::writable(ctx.accounts.to.address())];
        build.instruction(&System::id(), &accounts, &transfer_data(amount))?;

        Ok(build.finish()?)
    }

    /// One round: a System transfer of nothing from the rent payer, which names the rent payer as an
    /// account creation does, then the transfer of `amount`.
    pub fn build_paid_transfer_v1(ctx: &mut Context<BuildTransferV1>, amount: u64, bumps: &[u8]) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let mut build = Build::new(ctx.program_id, <BuildTransferV1 as TryAccounts>::HEADER_SIZE, &remaining, bumps)?;
        let to = ctx.accounts.to.address();

        build.instruction(&System::id(), &[Meta::rent_payer(), Meta::writable(to)], &transfer_data(0))?;

        let accounts = [Meta::writable_signer(ctx.accounts.from.address()), Meta::writable(to)];
        build.instruction(&System::id(), &accounts, &transfer_data(amount))?;

        Ok(build.finish()?)
    }
}

fn transfer_data(lamports: u64) -> Vec<u8> {
    [&SYSTEM_TRANSFER.to_le_bytes()[..], &lamports.to_le_bytes()].concat()
}

#[derive(Accounts)]
pub struct BuildTransferV1 {
    pub from: UncheckedAccount,
    pub to: UncheckedAccount,
}
