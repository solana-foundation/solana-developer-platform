//! `read_position_v1`: the owner's shares of a Kamino vault, what they are worth in the vault's
//! asset, and both mints, for the `vault.position` read interface. It builds no instructions.
//! Round 1 reads the vault and asks for its reserves, and round 2 prices the shares as
//! `build_withdraw_v1` does.

use anchor_lang::prelude::*;
use pinocchio::error::ProgramError;
use sdp_intents_builder::token::token_account_amount;
use sdp_intents_builder::Build;

use crate::kamino::KVAULT;
use crate::outcome::Outcome;
use crate::vault::{self, Holdings};

/// The accounts of the implementation, in its order. The implementation derives the owner's share
/// account from the share mint that the vault names.
#[derive(Accounts)]
pub struct ReadPositionV1 {
    #[account(owner = KVAULT)]
    pub vault: UncheckedAccount,
    pub share_mint: UncheckedAccount,
    pub owner_share_account: UncheckedAccount,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct ReadPositionV1Args<'a> {
    pub bumps: &'a [u8],
}

pub(crate) fn handler(ctx: &mut Context<ReadPositionV1>, args: ReadPositionV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let mut build = Build::new(ctx.program_id, <ReadPositionV1 as TryAccounts>::HEADER_SIZE, &remaining, args.bumps)?;
    let outcome = read_position(&mut build, ctx.accounts.vault.account(), ctx.accounts.owner_share_account.account())?;

    Ok(outcome.finish(build)?)
}

/// The outputs are the shares and the assets, each a `u64`, then the share mint and the asset. An
/// owner with no share account holds no shares.
fn read_position(build: &mut Build<'_>, vault: &AccountView, owner_share_account: &AccountView) -> Result<Outcome> {
    let state = vault::state(vault)?;
    let shares = token_account_amount(owner_share_account)?.unwrap_or(0);

    let Some(reserves) = build.require_accounts(&vault::reserve_addresses(&state))? else {
        return Ok(Outcome::NeedsAccounts);
    };

    let holdings = Holdings::read(&state, reserves)?;
    let assets = holdings.tokens_for(shares).and_then(|tokens| u64::try_from(tokens).ok());
    let assets = assets.ok_or(ProgramError::ArithmeticOverflow)?;

    build.output(&shares.to_le_bytes());
    build.output(&assets.to_le_bytes());
    build.output(state.shares_mint.as_ref());
    build.output(state.token_mint.as_ref());

    Ok(Outcome::Built)
}
