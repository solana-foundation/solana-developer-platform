//! `execute`: the owner's spend, then an inner intent that the buffer runs. The spend's legs move
//! the float: a withdrawal pays the buffer, and a deposit pays a new note of the owner from the
//! buffer. The inner intent then refills what the deposit took, such as a vault deposit that mints
//! the shares of the note. The program knows no protocol. No balance of the buffer, its lamports
//! included, ends the call lower than it started.
//!
//! The remaining accounts are the call's (`crate::call`).

use anchor_lang::prelude::*;
use sdp_intents_inner_intent::{InnerIntent, PdaSigner, RentPolicy, SignedTextPolicy, REGISTRY};

use crate::buffer::{FloatBound, OpenFloat, BUFFER_SEED};
use crate::call::Call;
use crate::error::PrivateEarnError;
use crate::{pool, RING_AUTH_SEED};

#[derive(Accounts)]
pub struct Execute {
    #[account(seeds = [BUFFER_SEED], bump)]
    pub buffer: UncheckedAccount,
    #[account(seeds = [RING_AUTH_SEED], bump)]
    pub ring_config: UncheckedAccount,
    #[account(address = REGISTRY @ PrivateEarnError::WrongAccount)]
    pub registry: UncheckedAccount,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct ExecuteArgs<'a> {
    pub pool_accounts: u8,
    pub spend: &'a [u8],
    /// The data of the registry's `check_intent` for the inner intent.
    pub check: &'a [u8],
}

impl Execute {
    pub fn handler(ctx: &mut Context<Self>, args: &ExecuteArgs<'_>) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let accounts = &ctx.accounts;

        let declared = [accounts.buffer.address(), accounts.ring_config.address(), accounts.registry.address()];
        let call = Call { pool_accounts: args.pool_accounts, check: args.check, declared: &declared };
        let call_accounts = call.accounts(args.spend, &remaining)?;

        let buffer_bump = [ctx.bumps.buffer];
        let buffer_seeds: [&[u8]; 2] = [BUFFER_SEED, &buffer_bump];
        let ring_seeds: [&[u8]; 2] = [RING_AUTH_SEED, &[ctx.bumps.ring_config]];
        let buffer = PdaSigner::new(&buffer_seeds, &crate::ID).map_err(ProgramError::from)?;
        let inner = InnerIntent::as_pda(
            call_accounts.inner,
            args.check,
            buffer,
            SignedTextPolicy::NoLabels,
            RentPolicy::ExternalOnly,
        )
        .map_err(ProgramError::from)?;

        let float = OpenFloat::open(accounts.buffer.account(), &remaining)?;

        pool::ring_transact(call_accounts.pool, args.spend, &[&ring_seeds, &buffer_seeds])?;
        inner.check()?.run()?;

        float.close(accounts.buffer.account(), &remaining, FloatBound::NoDecrease)
    }
}
