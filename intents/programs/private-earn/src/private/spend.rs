//! `execute_private`: SDP's ring program's `execute` (`crate::execute`) for a bunker owner. The
//! owner's wallet signs the inner intent's text, which the registry renders, and the shared PDA
//! signs the spend after the proof. Each withdrawal pays the buffer, each deposit comes from it, and
//! every token account of the buffer ends the call where it started, or at most one grid step above.
//! So the inner intent takes all that the spend withdraws, and the owner's new notes receive all
//! that it returns but the rounding, which the text names.

use alloc::vec::Vec;

use anchor_lang::prelude::*;
use sdp_intents_inner_intent::{CheckData, InnerIntent, REGISTRY};
use sdp_intents_render::{bunker_private_suffix, BUNKER_FLOAT_NOTE};

use crate::buffer::{Float, BUFFER_SEED};
use crate::error::PrivateEarnError;
use crate::execute::execute_hash;
use crate::pool::{self, Leg};
use crate::private::proof::{PrivateProof, NO_RECIPIENT};
use crate::private::users::{UsersV1, USERS_SEED};
use crate::private::{recent_slot, CLUSTER, OWNER_SEED};
use crate::RING_AUTH_SEED;

/// The token account's owner, in an SPL token account's data.
const TOKEN_OWNER: core::ops::Range<usize> = 32..64;

#[derive(Accounts)]
pub struct ExecutePrivate {
    #[account(seeds = [BUFFER_SEED], bump)]
    pub buffer: UncheckedAccount,
    #[account(seeds = [RING_AUTH_SEED], bump)]
    pub ring_config: UncheckedAccount,
    pub registry: UncheckedAccount,
    #[account(seeds = [OWNER_SEED], bump)]
    pub owner: UncheckedAccount,
    #[account(seeds = [USERS_SEED], bump)]
    pub users: Account<UsersV1>,
    pub slot_hashes: UncheckedAccount,
}

pub struct ExecutePrivateArgs<'a> {
    pub pool_accounts: u8,
    pub spend: &'a [u8],
    /// The data of the registry's `check_intent_message` for the inner intent.
    pub check: &'a [u8],
    pub private: &'a [u8],
    /// The slot that the text names.
    pub recent: u64,
}

impl ExecutePrivate {
    pub fn execute_private(
        &mut self,
        args: &ExecutePrivateArgs<'_>,
        remaining: &[AccountView],
        bumps: &ExecutePrivateBumps,
    ) -> Result<()> {
        require!(*self.registry.address() == REGISTRY, PrivateEarnError::WrongAccount);

        let (pool_slice, check_slice) =
            remaining.split_at_checked(usize::from(args.pool_accounts)).ok_or(PrivateEarnError::WrongAccount)?;
        let inner_addresses: Vec<&Address> = check_slice.iter().map(AccountView::address).collect();
        let expected = execute_hash(args.pool_accounts, args.check, &self.declared(), &inner_addresses);
        require!(pool::ring_data_hash(args.spend)? == Some(expected), PrivateEarnError::WrongAction);

        let buffer = self.buffer.address();
        let facts = pool::spend_facts(args.spend)?;
        check_legs(&pool::legs_with_accounts(&facts, pool_slice)?, buffer)?;
        let float = Float::read(remaining, buffer)?;

        let inner = InnerIntent { accounts: check_slice, check: args.check, caller: &crate::ID };
        let data = CheckData::read(args.check).map_err(ProgramError::from)?;
        let recent = recent_slot(self.slot_hashes.account(), args.recent)?;
        let suffix = bunker_private_suffix(CLUSTER, data.expires_at, &recent);
        let text = [&inner.checked_text()?[..], BUNKER_FLOAT_NOTE.as_bytes(), suffix.as_bytes()].concat();
        PrivateProof::read(args.private)?.check(&text, &facts, &self.users, self.owner.address(), &NO_RECIPIENT)?;

        let buffer_seeds: [&[u8]; 2] = [BUFFER_SEED, &[bumps.buffer]];
        let ring_seeds: [&[u8]; 2] = [RING_AUTH_SEED, &[bumps.ring_config]];
        let owner_seeds: [&[u8]; 2] = [OWNER_SEED, &[bumps.owner]];

        pool::ring_transact(pool_slice, args.spend, &[&ring_seeds, &buffer_seeds, &owner_seeds])?;
        inner.run(&data, &buffer_seeds)?;

        float.check_rounded(remaining, buffer)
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
fn check_legs(legs: &[(Leg, &[AccountView])], buffer: &Address) -> Result<()> {
    legs.iter().try_for_each(|(leg, accounts)| {
        let accounts = leg.accounts(accounts)?;
        let to_buffer = match accounts.authority {
            Some(authority) => authority.address() == buffer,
            None => accounts.token_account.try_borrow()?.get(TOKEN_OWNER) == Some(buffer.as_ref()),
        };
        require!(to_buffer, PrivateEarnError::WrongLegs);

        Ok(())
    })
}
