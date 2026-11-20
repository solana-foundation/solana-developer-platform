//! The guards evaluated in a program, for a span that a program runs by CPI. Lighthouse refuses to
//! run under CPI, so the registry's `check_intent_after` evaluates the same guards against the
//! guarded accounts before and after the span, with the bounds that the assertions encode.

use sdp_intents_engine::token::{is_token_account, AMOUNT, CLOSE_AUTHORITY, DELEGATE, DELEGATED_AMOUNT, OWNER};
use sdp_intents_spec::Address;

use crate::assertions::Guard;
use crate::guards::{GuardedAccount, TokenGuard};
use crate::GuardError;

const SOME: [u8; 4] = [1, 0, 0, 0];
const SYSTEM_PROGRAM: Address = Address([0; 32]);

impl Guard<'_, '_> {
    /// Fails unless every guard holds from `self.accounts`, the state before the span, to `after`,
    /// the same accounts in the same order after it.
    pub fn holds(&self, after: &[GuardedAccount<'_>]) -> Result<(), GuardError> {
        let guards = self.inputs()?.guards()?;
        let find = |address: &Address| after.iter().find(|account| account.address == *address);
        let before = |address: &Address| self.accounts.iter().find(|account| account.address == *address);

        for guard in &guards.lamports {
            let (before, after) = before(&guard.address).zip(find(&guard.address)).ok_or(GuardError::Violated)?;
            let change = i128::from(after.lamports).checked_sub(i128::from(before.lamports));
            check(change.is_some_and(|change| change >= guard.min_change))?;
        }

        for guard in &guards.tokens {
            let (before, after) = before(&guard.address).zip(find(&guard.address)).ok_or(GuardError::Violated)?;
            check(is_token(before) && is_token(after))?;
            token_holds(guard, before.data, after.data)?;
        }

        for guard in &guards.new_accounts {
            let account = find(&guard.address).ok_or(GuardError::Violated)?;
            check(is_token(account) && amount(account.data)? >= guard.min)?;
        }

        for guard in &guards.authorities {
            let (before, after) = before(&guard.address).zip(find(&guard.address)).ok_or(GuardError::Violated)?;
            let unchanged = guard.fields.iter().all(|field| {
                let range = usize::from(field.bytes.start)..usize::from(field.bytes.end);
                before.data.get(range.clone()).is_some() && before.data.get(range.clone()) == after.data.get(range)
            });
            check(unchanged)?;
        }

        for guard in &guards.frames {
            let account = find(&guard.address).ok_or(GuardError::Violated)?;
            let data_len = u64::try_from(account.data.len()).map_err(|_| GuardError::Overflow)?;
            check(account.owner == SYSTEM_PROGRAM && data_len == guard.data_len)?;
        }

        Ok(())
    }
}

fn token_holds(guard: &TokenGuard, before: &[u8], after: &[u8]) -> Result<(), GuardError> {
    if let Some(min_change) = guard.min_change {
        let change = i128::from(amount(after)?).checked_sub(i128::from(amount(before)?));
        check(change.is_some_and(|change| change >= min_change))?;
    }

    if !guard.authorities_fixed {
        return Ok(());
    }

    let unchanged = |range: core::ops::Range<usize>| {
        before.get(range.clone()).is_some() && before.get(range.clone()) == after.get(range)
    };
    check(unchanged(OWNER) && unchanged(CLOSE_AUTHORITY))?;

    match guard.delegation {
        None => check(unchanged(DELEGATE)),
        Some(delegation) => {
            let delegate = after.get(DELEGATE).ok_or(GuardError::Violated)?;
            let named = match delegation.to {
                Some(to) => delegate.get(..4) == Some(&SOME[..]) && delegate.get(4..) == Some(&to.0[..]),
                None => delegate.get(..4) == Some(&[0; 4][..]),
            };
            let delegated = after.get(DELEGATED_AMOUNT).and_then(|bytes| bytes.try_into().ok()).map(u64::from_le_bytes);

            check(named && delegated.is_some_and(|delegated| delegated <= delegation.max))
        }
    }
}

fn is_token(account: &GuardedAccount<'_>) -> bool {
    is_token_account(&account.owner, account.data)
}

fn amount(data: &[u8]) -> Result<u64, GuardError> {
    data.get(AMOUNT).and_then(|bytes| bytes.try_into().ok()).map(u64::from_le_bytes).ok_or(GuardError::Violated)
}

fn check(holds: bool) -> Result<(), GuardError> {
    if holds {
        Ok(())
    } else {
        Err(GuardError::Violated)
    }
}
