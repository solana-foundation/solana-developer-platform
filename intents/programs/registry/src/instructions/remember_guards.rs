use anchor_lang::prelude::*;
use sdp_intents_lighthouse::HELD_GUARDS_SEED;

use crate::verify;

/// The accounts of `remember_guards` and `check_guards` (`verify::held`).
#[derive(Accounts)]
pub struct HeldGuardAccounts {
    #[account(mut)]
    pub payer: Signer,
    #[account(mut, seeds = [HELD_GUARDS_SEED, payer.address().as_ref()], bump)]
    pub memory: UncheckedAccount,
    pub system_program: Program<System>,
    pub interface_version: UncheckedAccount,
    pub implementation_version: UncheckedAccount,
}

/// The arguments of both calls.
#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct HeldGuardArgs<'a> {
    pub intent: &'a [u8],
    pub outputs: &'a [u8],
    pub bumps: &'a [u8],
}

pub fn remember_guards(ctx: &mut Context<HeldGuardAccounts>, args: HeldGuardArgs<'_>) -> Result<()> {
    let passed = ctx.remaining_accounts();

    verify::remember_guards(&ctx.accounts, ctx.bumps.memory, &passed, args)
}
