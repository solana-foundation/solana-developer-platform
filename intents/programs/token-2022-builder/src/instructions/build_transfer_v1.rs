use alloc::string::String;
use alloc::vec::Vec;

use anchor_lang::prelude::*;
use sdp_intents_builder::programs::TOKEN_2022;
use sdp_intents_builder::token::TransferChecked;
use sdp_intents_builder::{Build, BuildError};

use crate::hook::{hook_accounts, AccountBytes};
use crate::preconditions::{self, CreatedDestination, Destination, TransferAccounts};
use crate::refusal::{finish, Stop};

/// The implementation's accounts, all readonly. The ATAs are those of Token-2022.
#[derive(Accounts)]
pub struct BuildTransferV1 {
    pub mint: UncheckedAccount,
    pub from: UncheckedAccount,
    pub to: UncheckedAccount,
    pub source: UncheckedAccount,
    pub destination: UncheckedAccount,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct BuildTransferV1Args<'a> {
    pub amount: u64,
    pub memo: Option<String>,
    pub bumps: &'a [u8],
}

pub(crate) fn handler(ctx: &mut Context<BuildTransferV1>, args: BuildTransferV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let mut build = Build::new(ctx.program_id, <BuildTransferV1 as TryAccounts>::HEADER_SIZE, &remaining, args.bumps)?;
    let accounts = TransferAccounts {
        mint: ctx.accounts.mint.account(),
        from: ctx.accounts.from.account(),
        to: ctx.accounts.to.account(),
        source: ctx.accounts.source.account(),
        destination: ctx.accounts.destination.account(),
    };

    finish(build_transfer(&mut build, &accounts, args.amount, args.memo.as_deref()), build)
}

/// Adds the instructions of the transfer: the destination ATA when it does not exist, the memo, and
/// `transferChecked` with the accounts of the mint's transfer hook. It adds nothing when it asks
/// for hook accounts.
///
/// The memo comes right before the transfer, because a destination that requires memos reads the
/// instruction before the transfer. The memo has no signer.
fn build_transfer<'a: 'v, 'v>(
    build: &mut Build<'a>,
    accounts: &TransferAccounts<'v>,
    amount: u64,
    memo: Option<&str>,
) -> core::result::Result<(), Stop> {
    let mint = accounts.mint.address();
    let to = accounts.to.address();

    let source = build.associated_token_address(accounts.from.address(), mint, &TOKEN_2022)?;
    check_address(accounts.source.address(), Some(source))?;

    let preconditions = preconditions::check(accounts, amount, memo.is_some())?;
    let created = CreatedDestination::new(mint, to);
    let destination_bytes = match preconditions.destination {
        Destination::Create => AccountBytes::Projected(created.bytes()),
        Destination::Exists => AccountBytes::Chain(accounts.destination),
    };

    let extra_accounts = match &preconditions.hook_program {
        Some(program) => match hook_accounts(build, accounts, destination_bytes, program, amount)? {
            Some(metas) => metas,
            None => return Ok(()),
        },
        None => Vec::new(),
    };

    let destination = match preconditions.destination {
        Destination::Create => Some(build.create_associated_token_account_idempotent(to, mint, &TOKEN_2022)?),
        Destination::Exists => Some(build.associated_token_address(to, mint, &TOKEN_2022)?),
    };

    check_address(accounts.destination.address(), destination)?;

    if let Some(memo) = memo {
        build.memo(&[], memo.as_bytes())?;
    }

    build.transfer_checked(&TransferChecked {
        token_program: &TOKEN_2022,
        source: accounts.source.address(),
        mint,
        destination: accounts.destination.address(),
        authority: accounts.from.address(),
        amount,
        decimals: preconditions.decimals,
        extra_accounts: &extra_accounts,
    })?;

    Ok(())
}

/// The implementation derives the source and the destination, so another account is a caller error.
fn check_address(given: &Address, derived: Option<Address>) -> core::result::Result<(), BuildError> {
    if derived.as_ref() != Some(given) {
        return Err(BuildError::WrongAccounts);
    }

    Ok(())
}
