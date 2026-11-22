use std::collections::BTreeMap;

use solana_address::Address;

use crate::ShieldedError;
/// An amount of one asset.
#[derive(Clone, Copy, Debug)]
pub struct Amount {
    pub asset: Address,
    pub amount: u64,
}

/// A note that a spend creates, for the wallet that the registry maps `owner` to.
#[derive(Clone, Copy, Debug)]
pub struct NoteOut {
    pub owner: Address,
    pub value: Amount,
}

/// A public amount that a spend deposits from `account` or withdraws to it.
#[derive(Clone, Copy, Debug)]
pub struct Leg {
    pub account: Address,
    pub value: Amount,
}

/// An associated token account, with what derives it.
#[derive(Clone, Copy, Debug)]
pub struct TokenAccount {
    pub address: Address,
    pub owner: Address,
    pub mint: Address,
    pub token_program: Address,
}

/// What a spend does (`DESIGN.md`, 4.17).
#[derive(Clone, Debug, Default)]
pub struct Statement {
    pub notes: Vec<NoteOut>,
    pub deposits: Vec<Leg>,
    pub withdrawals: Vec<Leg>,
}

impl Statement {
    /// For each asset, what the spend takes from the spender's notes: the notes that it creates
    /// plus its withdrawals, less its deposits. A deposit above that comes back as change.
    pub fn consumed(&self) -> Result<BTreeMap<Address, u64>, ShieldedError> {
        let created: Vec<Amount> =
            self.notes.iter().map(|note| note.value).chain(self.withdrawals.iter().map(|leg| leg.value)).collect();
        let deposited = totals(&self.deposits.iter().map(|leg| leg.value).collect::<Vec<_>>())?;

        Ok(totals(&created)?
            .into_iter()
            .filter_map(|(asset, amount)| {
                let funded = deposited.get(&asset).copied().unwrap_or_default();

                amount.checked_sub(funded).filter(|left| *left > 0).map(|left| (asset, left))
            })
            .collect())
    }
}

/// The sum of each asset's amounts.
pub(crate) fn totals(values: &[Amount]) -> Result<BTreeMap<Address, u64>, ShieldedError> {
    values.iter().try_fold(BTreeMap::new(), |mut totals, value| {
        let total: &mut u64 = totals.entry(value.asset).or_default();
        *total = total.checked_add(value.amount).ok_or_else(|| ShieldedError("an amount overflows".to_owned()))?;

        Ok(totals)
    })
}
