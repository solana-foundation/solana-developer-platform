use anchor_lang::prelude::*;
use sdp_intents_builder::account::is_uninitialized;
use sdp_intents_builder::{Build, BuildError, CreateAccountWithSeed, Meta};

use crate::EXTRA_ACCOUNT;

const SYSTEM_TRANSFER: u32 = 2;
/// The seed of the account that a paid transfer creates from `from`.
const PAID_SEED: &str = "sdp-paid-transfer";

#[derive(Accounts)]
pub struct BuildTransferV1 {
    pub from: UncheckedAccount,
    pub to: UncheckedAccount,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct BuildTransferV1Args<'a> {
    pub amount: u64,
    pub bumps: &'a [u8],
}

pub(crate) fn build_transfer(ctx: &mut Context<BuildTransferV1>, args: BuildTransferV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let mut build = Build::new(ctx.program_id, <BuildTransferV1 as TryAccounts>::HEADER_SIZE, &remaining, args.bumps)?;

    if args.amount == 0 {
        return Ok(build.refuse("zeroAmount", "the amount is zero")?);
    }

    let Some(_extra) = build.require_accounts(&[EXTRA_ACCOUNT])? else {
        return Ok(build.finish()?);
    };

    let accounts = [Meta::writable_signer(ctx.accounts.from.address()), Meta::writable(ctx.accounts.to.address())];
    build.instruction(&System::id(), &accounts, &transfer_data(args.amount))?;

    Ok(build.finish()?)
}

pub(crate) fn build_paid_transfer(ctx: &mut Context<BuildTransferV1>, args: BuildTransferV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let mut build = Build::new(ctx.program_id, <BuildTransferV1 as TryAccounts>::HEADER_SIZE, &remaining, args.bumps)?;
    let to = ctx.accounts.to.address();
    let from = ctx.accounts.from.address();
    let paid = CreateAccountWithSeed { base: from, seed: PAID_SEED, space: 0, owner: &crate::ID };

    let Some(views) = build.require_accounts(&[paid.address()?])? else {
        return Ok(build.finish()?);
    };

    if is_uninitialized(views.first().ok_or(BuildError::WrongAccounts)?) {
        build.create_account_with_seed_funded_by_payer(&paid)?;
    }

    let accounts = [Meta::writable_signer(ctx.accounts.from.address()), Meta::writable(to)];
    build.instruction(&System::id(), &accounts, &transfer_data(args.amount))?;

    Ok(build.finish()?)
}

fn transfer_data(lamports: u64) -> Vec<u8> {
    [&SYSTEM_TRANSFER.to_le_bytes()[..], &lamports.to_le_bytes()].concat()
}
