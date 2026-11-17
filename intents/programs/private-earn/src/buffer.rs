//! The buffer: the PDA that holds the program's float of each asset and share mint, and that runs
//! every inner intent. A call may move the float only within the call, so no token account of the
//! buffer ends a call lower than it started. A user's spend draws from the float, and the inner
//! intent refills it, so a user takes out only what the vault pays in.

use alloc::vec::Vec;

use anchor_lang::prelude::*;

use crate::error::PrivateEarnError;

pub const BUFFER_SEED: &[u8] = b"buffer";

const TOKEN_PROGRAM: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM: Address = Address::from_str_const("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const TOKEN_ACCOUNT_LEN: usize = 165;
#[cfg(feature = "private")]
const MINT: core::ops::Range<usize> = 0..32;
const OWNER: core::ops::Range<usize> = 32..64;
const AMOUNT: core::ops::Range<usize> = 64..72;
#[cfg(feature = "private")]
/// A mint's decimals, for SPL Token and Token-2022.
const MINT_DECIMALS: usize = 44;

/// The amount of each token account of the buffer that a call names, once each.
pub(crate) struct Float {
    amounts: Vec<(Address, u64)>,
}

impl Float {
    pub(crate) fn read(accounts: &[AccountView], buffer: &Address) -> Result<Self> {
        let amounts = accounts.iter().try_fold(Vec::new(), |mut amounts: Vec<(Address, u64)>, view| {
            let known = amounts.iter().any(|(address, _)| address == view.address());

            if let (false, Some(amount)) = (known, amount(view, buffer)?) {
                amounts.push((*view.address(), amount));
            }

            Ok::<_, ProgramError>(amounts)
        })?;

        Ok(Self { amounts })
    }

    /// Fails unless every account holds at least what it held at `read`.
    pub(crate) fn check(&self, accounts: &[AccountView], buffer: &Address) -> Result<()> {
        for (address, before) in &self.amounts {
            let view = accounts.iter().find(|view| view.address() == address).ok_or(PrivateEarnError::WrongAccount)?;
            let after = amount(view, buffer)?.unwrap_or(0);
            require!(after >= *before, PrivateEarnError::FloatDecreased);
        }

        Ok(())
    }
}

#[cfg(feature = "private")]
impl Float {
    /// Fails unless every account holds at least what it held at `read`, and at most one grid step
    /// more: 0.01 of its token. A spend fixes its amounts in its proof, and a vault pays a little
    /// more by the time that the call lands, so the owner's note takes the amount rounded down.
    /// The step also limits what a page that sets a smaller note keeps.
    pub(crate) fn check_rounded(&self, accounts: &[AccountView], buffer: &Address) -> Result<()> {
        for (address, before) in &self.amounts {
            let view = accounts.iter().find(|view| view.address() == address).ok_or(PrivateEarnError::WrongAccount)?;
            let after = amount(view, buffer)?.unwrap_or(0);
            let gained = after.checked_sub(*before).ok_or(PrivateEarnError::FloatDecreased)?;
            require!(gained <= grid_step(view, accounts)?, PrivateEarnError::FloatChanged);
        }

        Ok(())
    }
}

#[cfg(feature = "private")]
/// 0.01 of the token of `token_account`, from its mint among `accounts`: 10^(decimals - 2), or 1
/// for a mint of 2 decimals or fewer.
fn grid_step(token_account: &AccountView, accounts: &[AccountView]) -> Result<u64> {
    let data = token_account.try_borrow()?;
    let mint = data.get(MINT).ok_or(PrivateEarnError::BadData)?;
    let mint = accounts.iter().find(|view| view.address().as_ref() == mint).ok_or(PrivateEarnError::WrongAccount)?;
    require!(mint.owned_by(&TOKEN_PROGRAM) || mint.owned_by(&TOKEN_2022_PROGRAM), PrivateEarnError::WrongAccount);

    let decimals = *mint.try_borrow()?.get(MINT_DECIMALS).ok_or(PrivateEarnError::BadData)?;

    Ok(10u64.checked_pow(u32::from(decimals.saturating_sub(2))).ok_or(PrivateEarnError::BadData)?)
}

/// The amount of a Token or Token-2022 account that `buffer` owns, and `None` for any other
/// account.
fn amount(view: &AccountView, buffer: &Address) -> Result<Option<u64>> {
    if !(view.owned_by(&TOKEN_PROGRAM) || view.owned_by(&TOKEN_2022_PROGRAM)) {
        return Ok(None);
    }

    let data = view.try_borrow()?;

    if data.len() < TOKEN_ACCOUNT_LEN || data.get(OWNER) != Some(buffer.as_ref()) {
        return Ok(None);
    }

    let amount = data.get(AMOUNT).and_then(|bytes| bytes.first_chunk::<8>()).ok_or(PrivateEarnError::BadData)?;

    Ok(Some(u64::from_le_bytes(*amount)))
}
