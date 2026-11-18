//! The call that a spend pays for. The remaining accounts of `execute` and `execute_private` are the
//! `ring_transact`'s accounts, `pool_accounts` of them, then the inner intent's. The spend must name
//! the call in its `ring_data_hash` ([`execute_hash`]), so a signed spend pays for no other call.

use alloc::vec::Vec;

use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;

use crate::error::PrivateEarnError;
use crate::pool;

pub const EXECUTE_ACTION: &[u8] = b"sdp-ring/execute/v1";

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

/// The remaining accounts of a call that the spend names.
pub(crate) struct CallAccounts<'v> {
    pub pool: &'v [AccountView],
    pub inner: &'v [AccountView],
}

/// What a spend must name: its `check_intent` data and the call's declared accounts.
pub(crate) struct Call<'a> {
    pub pool_accounts: u8,
    pub check: &'a [u8],
    pub declared: &'a [&'a Address],
}

impl Call<'_> {
    /// Splits `remaining` after the pool's accounts, and fails unless `spend` names this call.
    pub(crate) fn accounts<'v>(&self, spend: &[u8], remaining: &'v [AccountView]) -> Result<CallAccounts<'v>> {
        let (pool, inner) =
            remaining.split_at_checked(usize::from(self.pool_accounts)).ok_or(PrivateEarnError::WrongAccount)?;
        let inner_addresses: Vec<&Address> = inner.iter().map(AccountView::address).collect();
        let expected = execute_hash(self.pool_accounts, self.check, self.declared, &inner_addresses);
        require!(pool::ring_data_hash(spend)? == Some(expected), PrivateEarnError::WrongAction);

        Ok(CallAccounts { pool, inner })
    }
}
