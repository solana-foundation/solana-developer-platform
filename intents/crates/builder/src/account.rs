//! Accounts of other programs, read in place. Each layout struct has alignment 1 and starts with
//! its 8-byte discriminator, so a reader casts the account data without a copy.
//!
//! A builder asks [`slot`] whether an account exists, never its lamports. Anyone can send lamports
//! to an address before a program creates an account there. The runtime then counts the address as
//! an account, and every create still allocates and assigns over the lamports.

use bytemuck::Pod;
use pinocchio::account::{AccountView, Ref};
use pinocchio::address::Address;

use crate::programs::SYSTEM;

/// An account type of another program.
pub trait ProgramAccount: Pod {
    const OWNER: Address;
    /// The first 8 bytes of the data, such as an Anchor discriminator.
    const DISCRIMINATOR: [u8; 8];
}

/// `account` as `T`, read in place, or `None` when `T::OWNER` does not own it or its data is not a
/// `T`. A longer account is valid, because a program can grow an account.
pub fn read<T: ProgramAccount>(account: &AccountView) -> Option<Ref<'_, T>> {
    if !account.owned_by(&T::OWNER) {
        return None;
    }

    let data = account.try_borrow().ok()?;

    Ref::filter_map(data, cast::<T>).ok()
}

fn cast<T: ProgramAccount>(data: &[u8]) -> Option<&T> {
    if data.first_chunk::<8>() != Some(&T::DISCRIMINATOR) {
        return None;
    }

    bytemuck::try_from_bytes(data.get(..core::mem::size_of::<T>())?).ok()
}

/// What an account holds, as its program sees it. A caller handles each of the three states.
#[must_use]
#[derive(Debug, PartialEq, Eq)]
pub enum Slot<T> {
    /// The System program owns the account, and it has no data. Its lamports do not count.
    Uninitialized,
    Initialized(T),
    /// Another program owns the account, or its data is not the type that the caller expects.
    Foreign,
}

/// `account` as a `T`, or the state that stops it being one.
pub fn slot<T: ProgramAccount>(account: &AccountView) -> Slot<Ref<'_, T>> {
    if is_uninitialized(account) {
        return Slot::Uninitialized;
    }

    read::<T>(account).map_or(Slot::Foreign, Slot::Initialized)
}

/// The System program owns `account`, and it has no data: no program created an account there.
pub fn is_uninitialized(account: &AccountView) -> bool {
    account.owned_by(&SYSTEM) && account.data_len() == 0
}
