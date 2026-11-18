//! The Privacy Rings pool's instructions that the program calls, in their wire layouts:
//! `TransactIxData` and `CreateRingConfigData` of `spr-interface` 0.10.0, in
//! `src/instruction/instruction_data`, wincode with `u8` counts and tags.

#[cfg(feature = "private")]
use alloc::vec::Vec;

use anchor_lang::prelude::*;

use crate::error::PrivateEarnError;
use crate::reader::Reader;

pub const POOL: Address = Address::from_str_const("ring1GaLCuJnkUMVkX2JeZLTTX17wKsV4fZmPVzXANW");

pub(crate) const CREATE_RING_CONFIG: u8 = 8;
const RING_TRANSACT: u8 = 19;

/// `expiry_unix_ts`, `tx_viewing_pk`, and `salt`, which come before the interface transfers.
const TRANSFERS_OFFSET: usize = 8 + 33 + 16;
const SPL_DEPOSIT_TAG: u8 = 2;
const MAX_TRANSFER_TAG: u8 = 3;

/// The `ring_data_hash` of a `ring_transact`'s data, which follows the interface transfers and
/// `data_hash`.
pub(crate) fn ring_data_hash(spend: &[u8]) -> Result<Option<[u8; 32]>> {
    let mut reader = Reader::at(spend, TRANSFERS_OFFSET);
    let transfers = reader.byte()?;

    for _ in 0..transfers {
        let tag = reader.byte()?;
        require!(tag <= MAX_TRANSFER_TAG, PrivateEarnError::BadData);

        let bump = usize::from(tag >= SPL_DEPOSIT_TAG);
        reader.skip(8_usize.checked_add(bump).ok_or(PrivateEarnError::BadData)?)?;
    }

    reader.option_hash()?;

    reader.option_hash()
}

#[cfg(feature = "private")]
/// A public leg of a spend: an SPL deposit into the pool, or an SPL withdrawal from it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Leg {
    Deposit(u64),
    Withdrawal(u64),
}

#[cfg(feature = "private")]
/// The legs that a spend's data holds at most.
pub(crate) const MAX_LEGS: usize = 4;
#[cfg(feature = "private")]
/// Each SPL leg passes five accounts, last among the pool's.
pub(crate) const LEG_ACCOUNTS: usize = 5;

#[cfg(feature = "private")]
/// The accounts of an SPL leg that the program checks.
pub(crate) struct LegAccounts<'v> {
    pub mint: &'v AccountView,
    /// The token authority of a deposit. A withdrawal has none.
    pub authority: Option<&'v AccountView>,
    pub token_account: &'v AccountView,
}

#[cfg(feature = "private")]
impl Leg {
    /// The leg's accounts, in the pool's order: a deposit passes the mint, the SPL interface, the
    /// token authority, the token account, and the token program. A withdrawal passes the pool's
    /// CPI authority, the mint, the SPL interface, the token account, and the token program.
    pub(crate) fn accounts(self, accounts: &[AccountView]) -> Result<LegAccounts<'_>> {
        match (self, accounts) {
            (Leg::Deposit(_), [mint, _, authority, token_account, _]) => {
                Ok(LegAccounts { mint, authority: Some(authority), token_account })
            }
            (Leg::Withdrawal(_), [_, mint, _, token_account, _]) => {
                Ok(LegAccounts { mint, authority: None, token_account })
            }
            _ => Err(PrivateEarnError::WrongLegs.into()),
        }
    }
}

#[cfg(feature = "private")]
/// What the program reads of a spend: its expiry, its public legs, the owner that each output
/// names inline, and the `private_tx_hash` that its proof shares.
pub(crate) struct SpendFacts {
    pub expiry: u64,
    pub legs: [Option<Leg>; MAX_LEGS],
    pub output_owners: Vec<[u8; 32]>,
    pub private_tx_hash: [u8; 32],
}

#[cfg(feature = "private")]
const OWNER_TAG_INLINE: u8 = 0;

#[cfg(feature = "private")]
/// Reads `TransactIxData` up to `private_tx_hash`, which follows the outputs and the messages. A SOL
/// leg fails, because the program's checks read only SPL legs.
pub(crate) fn spend_facts(spend: &[u8]) -> Result<SpendFacts> {
    let mut reader = Reader::at(spend, 0);
    let expiry = u64::from_le_bytes(*reader.take(8)?.first_chunk::<8>().ok_or(PrivateEarnError::BadData)?);
    reader.skip(33 + 16)?;

    let mut legs = [None; MAX_LEGS];
    let count = reader.byte()?;
    require!(usize::from(count) <= MAX_LEGS, PrivateEarnError::BadData);

    for leg in legs.iter_mut().take(usize::from(count)) {
        let tag = reader.byte()?;
        require!((SPL_DEPOSIT_TAG..=MAX_TRANSFER_TAG).contains(&tag), PrivateEarnError::BadData);

        let amount = u64::from_le_bytes(*reader.take(8)?.first_chunk::<8>().ok_or(PrivateEarnError::BadData)?);
        reader.skip(1)?;
        *leg = Some(if tag == SPL_DEPOSIT_TAG { Leg::Deposit(amount) } else { Leg::Withdrawal(amount) });
    }

    reader.option_hash()?;
    reader.option_hash()?;

    let mut output_owners = Vec::new();
    for _ in 0..reader.byte()? {
        reader.skip(32)?;

        match reader.byte()? {
            OWNER_TAG_INLINE => {
                output_owners.push(*reader.take(32)?.first_chunk::<32>().ok_or(PrivateEarnError::BadData)?)
            }
            _ => reader.skip(1)?,
        }

        if reader.byte()? == 1 {
            reader.u16_vec()?;
        }
    }

    for _ in 0..reader.byte()? {
        reader.skip(32)?;
        reader.u16_vec()?;
    }

    let private_tx_hash = *reader.take(32)?.first_chunk::<32>().ok_or(PrivateEarnError::BadData)?;

    Ok(SpendFacts { expiry, legs, output_owners, private_tx_hash })
}

#[cfg(feature = "private")]
pub(crate) struct LegWithAccounts<'v> {
    pub leg: Leg,
    pub accounts: &'v [AccountView],
}

#[cfg(feature = "private")]
/// Each leg of `facts` with its accounts, which are the last of `pool`'s, in the legs' order.
pub(crate) fn legs_with_accounts<'v>(facts: &SpendFacts, pool: &'v [AccountView]) -> Result<Vec<LegWithAccounts<'v>>> {
    let legs: Vec<Leg> = facts.legs.iter().flatten().copied().collect();
    let tail = legs.len().checked_mul(LEG_ACCOUNTS).ok_or(PrivateEarnError::BadData)?;
    let start = pool.len().checked_sub(tail).ok_or(PrivateEarnError::WrongAccount)?;
    let accounts = pool.get(start..).ok_or(PrivateEarnError::WrongAccount)?;

    Ok(legs
        .into_iter()
        .zip(accounts.chunks(LEG_ACCOUNTS))
        .map(|(leg, accounts)| LegWithAccounts { leg, accounts })
        .collect())
}

/// Passes `spend` to the pool's `ring_transact` with `accounts`, in the pool's order. The program
/// signs for each PDA of `signers`: the ring's config, and the buffer when a leg deposits from it.
pub(crate) fn ring_transact(accounts: &[AccountView], spend: &[u8], signers: &[&[&[u8]]]) -> Result<()> {
    let data = [&[RING_TRANSACT][..], spend].concat();

    crate::cpi::invoke_signed(&POOL, accounts, &data, signers)
}
