//! `execute_private`: SDP's ring program's `execute` for a bunker owner. The owner's wallet signs
//! the inner intent's text, which the registry renders, and the shared PDA signs the spend after
//! the proof. Each withdrawal pays the buffer, each deposit comes from it, and every token account
//! of the buffer ends the call where it started, or at most one grid step above. So the inner intent
//! takes all that the spend withdraws, and the owner's new notes receive all that it returns but the
//! rounding, which the text names.
//!
//! The remaining accounts are the call's (`crate::call`).

use anchor_lang::prelude::*;
use sdp_intents_inner_intent::{CheckData, InnerIntent, REGISTRY, SLOT_HASHES};
use sdp_intents_render::{bunker_private_suffix, BUNKER_FLOAT_NOTE};

use crate::buffer::{Float, BUFFER_SEED};
use crate::call::Call;
use crate::error::PrivateEarnError;
use crate::pool::{self, LegWithAccounts};
use crate::private::proof::{PrivateProof, NO_RECIPIENT};
use crate::private::{recent_slot, CLUSTER, OWNER_SEED};
use crate::state::{UsersV1, USERS_SEED};
use crate::RING_AUTH_SEED;

/// The token account's owner, in an SPL token account's data.
const TOKEN_OWNER: core::ops::Range<usize> = 32..64;

#[derive(Accounts)]
pub struct ExecutePrivate {
    #[account(seeds = [BUFFER_SEED], bump)]
    pub buffer: UncheckedAccount,
    #[account(seeds = [RING_AUTH_SEED], bump)]
    pub ring_config: UncheckedAccount,
    #[account(address = REGISTRY @ PrivateEarnError::WrongAccount)]
    pub registry: UncheckedAccount,
    #[account(seeds = [OWNER_SEED], bump)]
    pub owner: UncheckedAccount,
    #[account(seeds = [USERS_SEED], bump)]
    pub users: Account<UsersV1>,
    #[account(address = SLOT_HASHES @ PrivateEarnError::WrongAccount)]
    pub slot_hashes: UncheckedAccount,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct ExecutePrivateArgs<'a> {
    pub pool_accounts: u8,
    pub spend: &'a [u8],
    /// The data of the registry's `check_intent_message` for the inner intent.
    pub check: &'a [u8],
    /// The spend's proof, the user tree's root, and the recovery records.
    pub private: &'a [u8],
    /// The slot that the text names.
    pub recent: u64,
}

impl ExecutePrivate {
    pub fn handler(ctx: &mut Context<Self>, args: &ExecutePrivateArgs<'_>) -> Result<()> {
        let remaining = ctx.remaining_accounts();
        let accounts = &ctx.accounts;

        let call = Call { pool_accounts: args.pool_accounts, check: args.check, declared: &accounts.declared() };
        let call_accounts = call.accounts(args.spend, &remaining)?;

        let buffer = accounts.buffer.address();
        let facts = pool::spend_facts(args.spend)?;
        check_legs(&pool::legs_with_accounts(&facts, call_accounts.pool)?, buffer)?;
        let float = Float::read(&remaining, buffer)?;

        let inner = InnerIntent { accounts: call_accounts.inner, check: args.check, caller: &crate::ID };
        let data = CheckData::read(args.check).map_err(ProgramError::from)?;
        let recent = recent_slot(accounts.slot_hashes.account(), args.recent)?;
        let suffix = bunker_private_suffix(CLUSTER, data.expires_at, &recent);
        let text = [&inner.checked_text()?[..], BUNKER_FLOAT_NOTE.as_bytes(), suffix.as_bytes()].concat();
        let proof = PrivateProof::read(args.private)?;
        proof.check(&text, &facts, &accounts.users, accounts.owner.address(), &NO_RECIPIENT)?;

        let buffer_seeds: [&[u8]; 2] = [BUFFER_SEED, &[ctx.bumps.buffer]];
        let ring_seeds: [&[u8]; 2] = [RING_AUTH_SEED, &[ctx.bumps.ring_config]];
        let owner_seeds: [&[u8]; 2] = [OWNER_SEED, &[ctx.bumps.owner]];

        pool::ring_transact(call_accounts.pool, args.spend, &[&ring_seeds, &buffer_seeds, &owner_seeds])?;
        inner.run(&data, &buffer_seeds)?;

        float.check_rounded(&remaining, buffer)
    }

    fn declared(&self) -> [&Address; 5] {
        [
            self.buffer.address(),
            self.ring_config.address(),
            self.registry.address(),
            self.owner.address(),
            self.users.address(),
        ]
    }
}

/// A withdrawal pays a token account of the buffer, and a deposit's authority is the buffer.
fn check_legs(legs: &[LegWithAccounts<'_>], buffer: &Address) -> Result<()> {
    legs.iter().try_for_each(|LegWithAccounts { leg, accounts }| {
        let accounts = leg.accounts(accounts)?;
        let to_buffer = match accounts.authority {
            Some(authority) => authority.address() == buffer,
            None => accounts.token_account.try_borrow()?.get(TOKEN_OWNER) == Some(buffer.as_ref()),
        };
        require!(to_buffer, PrivateEarnError::WrongLegs);

        Ok(())
    })
}
