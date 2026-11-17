//! The state after a shielded spend that runs in the same program instruction as the intents that
//! follow it, as a ring program's spend does (`DESIGN.md`, 4.17). Its proof binds those intents, so
//! the spend cannot run first in a simulation. The planner applies only what the pool enforces:
//! each public leg moves exactly its amount, into or out of the leg account's associated token
//! account, or its lamports for SOL. A note is private and changes no account.
//!
//! An onchain check rebuilds each later intent against the real state, so a wrong projection fails
//! the transaction and cannot change what it runs.

use sdp_intents_engine::{associated_token_account, Chain};
use sdp_intents_spec::Address;

use crate::programs::TOKEN_PROGRAM;
use crate::{Account, PlanError, ShieldedLeg};

const SOL: Address = Address([0; 32]);
const MINT_LEN: usize = 82;
const TOKEN_ACCOUNT_LEN: usize = 165;
const TOKEN_ACCOUNT_RENT: u64 = 2_039_280;
const AMOUNT: core::ops::Range<usize> = 64..72;
const INITIALIZED: u8 = 1;
const STATE: usize = 108;

/// A public leg with its direction: a withdrawal credits the account, and a deposit debits it.
#[derive(Clone, Copy, Debug)]
struct Move {
    account: Address,
    asset: Address,
    amount: u64,
    credit: bool,
}

/// The projected accounts, once every account that the legs touch is read.
pub(crate) struct Projection {
    moves: Vec<Move>,
    state: Option<Vec<(Address, Account)>>,
}

pub(crate) enum Projected<'p> {
    Missing(Vec<Address>),
    Ready(&'p [(Address, Account)]),
}

impl Projection {
    pub(crate) fn new(withdrawals: &[ShieldedLeg], deposits: &[ShieldedLeg]) -> Self {
        let leg = |credit| {
            move |leg: &ShieldedLeg| Move { account: leg.account, asset: leg.asset, amount: leg.amount, credit }
        };
        let moves = withdrawals.iter().map(leg(true)).chain(deposits.iter().map(leg(false))).collect();

        Self { moves, state: None }
    }

    pub(crate) fn resolve<C: Chain>(&mut self, chain: &C) -> Result<Projected<'_>, PlanError> {
        if self.state.is_none() {
            let missing = self.missing(chain);

            if !missing.is_empty() {
                return Ok(Projected::Missing(missing));
            }

            self.state = Some(self.project(chain)?);
        }

        Ok(Projected::Ready(self.state.as_deref().unwrap_or_default()))
    }

    /// The mints, then the accounts that the legs move, that `chain` does not hold.
    fn missing<C: Chain>(&self, chain: &C) -> Vec<Address> {
        let mints = self.moves.iter().filter(|leg| leg.asset != SOL).map(|leg| leg.asset);
        let mints_known = mints.clone().all(|mint| chain.account(&mint).is_some());
        let wanted: Vec<Address> = match mints_known {
            false => mints.collect(),
            true => self.moves.iter().filter_map(|leg| self.target(chain, leg).ok()).collect(),
        };

        wanted.into_iter().filter(|address| chain.account(address).is_none()).fold(
            Vec::new(),
            |mut missing, address| {
                if !missing.contains(&address) {
                    missing.push(address);
                }

                missing
            },
        )
    }

    /// The account that a leg moves: the leg account itself for SOL, and its associated token
    /// account under the mint's token program otherwise.
    fn target<C: Chain>(&self, chain: &C, leg: &Move) -> Result<Address, PlanError> {
        if leg.asset == SOL {
            return Ok(leg.account);
        }

        let mint = chain.account(&leg.asset).ok_or(PlanError::NotAMint(leg.asset))?;

        associated_token_account(&leg.account, &leg.asset, mint.owner).ok_or(PlanError::NoRegistryAddress)
    }

    fn project<C: Chain>(&self, chain: &C) -> Result<Vec<(Address, Account)>, PlanError> {
        self.moves.iter().try_fold(Vec::new(), |mut state: Vec<(Address, Account)>, leg| {
            let target = self.target(chain, leg)?;
            let current = match state.iter().position(|(address, _)| *address == target) {
                Some(position) => Some(state.swap_remove(position).1),
                None => chain.account(&target).map(|account| Account {
                    owner: *account.owner,
                    lamports: account.lamports,
                    data: account.data.to_vec(),
                }),
            };
            let moved = match leg.asset == SOL {
                true => move_lamports(current, leg)?,
                false => move_tokens(current, leg, chain)?,
            };
            state.push((target, moved));

            Ok(state)
        })
    }
}

fn move_lamports(current: Option<Account>, leg: &Move) -> Result<Account, PlanError> {
    let mut account = current.unwrap_or(Account { owner: SOL, lamports: 0, data: Vec::new() });
    account.lamports = shift(account.lamports, leg)?;

    Ok(account)
}

/// An account that does not exist is a fresh Token account, as the spend's `CreateIdempotent`
/// makes it. A Token-2022 account has extensions that this does not lay out, so it must exist.
fn move_tokens<C: Chain>(current: Option<Account>, leg: &Move, chain: &C) -> Result<Account, PlanError> {
    let exists = current.as_ref().is_some_and(|account| account.data.len() >= TOKEN_ACCOUNT_LEN);
    let mut account = match (current, exists) {
        (Some(account), true) => account,
        _ => new_token_account(leg, chain)?,
    };

    let amount = account
        .data
        .get(AMOUNT)
        .and_then(|bytes| bytes.try_into().ok())
        .map(u64::from_le_bytes)
        .ok_or(PlanError::CannotProject("a leg's token account has no amount"))?;
    let moved = shift(amount, leg)?;
    account
        .data
        .get_mut(AMOUNT)
        .ok_or(PlanError::CannotProject("a leg's token account has no amount"))?
        .copy_from_slice(&moved.to_le_bytes());

    Ok(account)
}

fn new_token_account<C: Chain>(leg: &Move, chain: &C) -> Result<Account, PlanError> {
    let mint =
        chain.account(&leg.asset).filter(|mint| mint.data.len() >= MINT_LEN).ok_or(PlanError::NotAMint(leg.asset))?;

    if *mint.owner != TOKEN_PROGRAM {
        return Err(PlanError::CannotProject("a Token-2022 leg needs its token account to exist"));
    }

    let mut data = vec![0; TOKEN_ACCOUNT_LEN];
    data.get_mut(..32).ok_or(PlanError::CannotProject("token layout"))?.copy_from_slice(&leg.asset.0);
    data.get_mut(32..64).ok_or(PlanError::CannotProject("token layout"))?.copy_from_slice(&leg.account.0);
    *data.get_mut(STATE).ok_or(PlanError::CannotProject("token layout"))? = INITIALIZED;

    Ok(Account { owner: TOKEN_PROGRAM, lamports: TOKEN_ACCOUNT_RENT, data })
}

fn shift(value: u64, leg: &Move) -> Result<u64, PlanError> {
    match leg.credit {
        true => value.checked_add(leg.amount).ok_or(PlanError::CannotProject("a credit overflows")),
        false => {
            value.checked_sub(leg.amount).ok_or(PlanError::CannotProject("a deposit exceeds the account's balance"))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use sdp_intents_engine::AccountData;

    use super::*;

    const OWNER: Address = Address([3; 32]);
    const MINT: Address = Address([4; 32]);

    struct Accounts(HashMap<Address, Account>);

    impl Chain for Accounts {
        fn account(&self, address: &Address) -> Option<AccountData<'_>> {
            self.0.get(address).map(|account| AccountData {
                owner: &account.owner,
                data: &account.data,
                lamports: account.lamports,
            })
        }
    }

    fn mint() -> Account {
        Account { owner: TOKEN_PROGRAM, lamports: 1, data: vec![0; MINT_LEN] }
    }

    #[test]
    fn a_withdrawal_asks_for_the_mint_then_its_account_then_credits_a_new_account() {
        let mut projection = Projection::new(&[ShieldedLeg { account: OWNER, asset: MINT, amount: 7 }], &[]);
        let mut chain = Accounts(HashMap::new());

        let Ok(Projected::Missing(first)) = projection.resolve(&chain) else { panic!("asks for the mint") };
        assert_eq!(first, [MINT]);
        chain.0.insert(MINT, mint());

        let ata = associated_token_account(&OWNER, &MINT, &TOKEN_PROGRAM).unwrap();
        let Ok(Projected::Missing(second)) = projection.resolve(&chain) else { panic!("asks for the account") };
        assert_eq!(second, [ata]);
        chain.0.insert(ata, Account { owner: SOL, lamports: 0, data: Vec::new() });

        let Ok(Projected::Ready(state)) = projection.resolve(&chain) else { panic!("projects") };
        let [(address, account)] = state else { panic!("one account") };
        assert_eq!(*address, ata);
        assert_eq!(account.data[AMOUNT], 7u64.to_le_bytes());
        assert_eq!(account.data[32..64], OWNER.0);
    }

    #[test]
    fn a_deposit_above_the_balance_is_refused() {
        let debit = [ShieldedLeg { account: OWNER, asset: SOL, amount: 5 }];
        let chain = Accounts(HashMap::from([(OWNER, Account { owner: SOL, lamports: 4, data: Vec::new() })]));

        assert!(Projection::new(&[], &debit).resolve(&chain).is_err());
    }
}
