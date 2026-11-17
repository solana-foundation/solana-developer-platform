//! `execute`: the owner's spend, then an inner intent that the buffer runs. The spend's legs move
//! the float: a withdrawal pays the buffer, and a deposit pays a new note of the owner from the
//! buffer. The inner intent then refills what the deposit took, such as a vault deposit that mints
//! the shares of the note. The program knows no protocol.
//!
//! The remaining accounts are the `ring_transact`'s accounts, `pool_accounts` of them, then
//! `check_intent`'s. The spend must name this call in its `ring_data_hash` ([`execute_hash`]), so a
//! signed spend pays for no other call.

use alloc::vec::Vec;

use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;

use crate::buffer::{Float, BUFFER_SEED};
use crate::error::PrivateEarnError;
use crate::{pool, RING_AUTH_SEED};
use sdp_intents_inner_intent::{CheckData, InnerIntent, REGISTRY};

pub const EXECUTE_ACTION: &[u8] = b"sdp-ring/execute/v1";

#[derive(Accounts)]
pub struct Execute {
    #[account(seeds = [BUFFER_SEED], bump)]
    pub buffer: UncheckedAccount,
    #[account(seeds = [RING_AUTH_SEED], bump)]
    pub ring_config: UncheckedAccount,
    pub registry: UncheckedAccount,
}

/// SHA-256 of the domain, the count of the pool's accounts, the inner intent's `check_intent` data,
/// then the addresses of the declared accounts and the inner intent's accounts. The pool's accounts
/// are left out, because the proof binds them.
pub fn execute_hash(pool_accounts: u8, check: &[u8], declared: &[&Address], inner: &[&Address]) -> [u8; 32] {
    let pool_accounts = [pool_accounts];
    let arguments: [&[u8]; 3] = [EXECUTE_ACTION, &pool_accounts, check];
    let addresses = declared.iter().chain(inner).map(|address| address.as_ref());
    let parts: Vec<&[u8]> = arguments.into_iter().chain(addresses).collect();

    hashv(&parts).to_bytes()
}

pub struct ExecuteArgs<'a> {
    pub pool_accounts: u8,
    pub spend: &'a [u8],
    pub check: &'a [u8],
}

impl Execute {
    pub fn execute(&mut self, args: &ExecuteArgs<'_>, remaining: &[AccountView], bumps: &ExecuteBumps) -> Result<()> {
        require!(*self.registry.address() == REGISTRY, PrivateEarnError::WrongAccount);

        let (pool_slice, check_slice) =
            remaining.split_at_checked(usize::from(args.pool_accounts)).ok_or(PrivateEarnError::WrongAccount)?;
        let inner_addresses: Vec<&Address> = check_slice.iter().map(AccountView::address).collect();
        let expected = execute_hash(args.pool_accounts, args.check, &self.declared(), &inner_addresses);
        require!(pool::ring_data_hash(args.spend)? == Some(expected), PrivateEarnError::WrongAction);

        let buffer = self.buffer.address();
        let float = Float::read(remaining, buffer)?;
        let buffer_seeds: [&[u8]; 2] = [BUFFER_SEED, &[bumps.buffer]];
        let ring_seeds: [&[u8]; 2] = [RING_AUTH_SEED, &[bumps.ring_config]];

        pool::ring_transact(pool_slice, args.spend, &[&ring_seeds, &buffer_seeds])?;
        let inner = InnerIntent { accounts: check_slice, check: args.check, caller: &crate::ID };
        inner.check()?;
        inner.run(&CheckData::read(args.check).map_err(ProgramError::from)?, &buffer_seeds)?;

        float.check(remaining, buffer)
    }

    fn declared(&self) -> [&Address; 3] {
        [self.buffer.address(), self.ring_config.address(), self.registry.address()]
    }
}
