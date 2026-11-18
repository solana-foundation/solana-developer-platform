//! `shield_private`: a public deposit into a new note of a bunker owner. The pool lets a note carry
//! the owner's mark only when its owner signs, so the shared PDA signs, after the proof. The text
//! names the deposit, and the spend may hold no other leg, so a page cannot pay any of it elsewhere.

use alloc::format;
use alloc::string::{String, ToString};

use anchor_lang::prelude::*;
use sdp_intents_render::{base58, bunker_private_suffix, with_decimals, RecentSlot};
use sdp_intents_spec::Address as SpecAddress;

use crate::error::PrivateEarnError;
use crate::pool::{self, Leg};
use crate::private::proof::{PrivateProof, NO_RECIPIENT};
use crate::private::users::{UsersV1, USERS_SEED};
use crate::private::{recent_slot, CLUSTER, OWNER_SEED};
use crate::RING_AUTH_SEED;

/// A mint's decimals are byte 44 of its data, for SPL Token and Token-2022.
const MINT_DECIMALS: usize = 44;

#[derive(Accounts)]
pub struct ShieldPrivate {
    #[account(seeds = [OWNER_SEED], bump)]
    pub owner: UncheckedAccount,
    #[account(seeds = [RING_AUTH_SEED], bump)]
    pub ring_config: UncheckedAccount,
    #[account(seeds = [USERS_SEED], bump)]
    pub users: Account<UsersV1>,
    pub slot_hashes: UncheckedAccount,
}

impl ShieldPrivate {
    /// The remaining accounts are the pool's, in its order.
    pub fn shield(
        &mut self,
        spend: &[u8],
        private: &[u8],
        recent: u64,
        pool: &[AccountView],
        bumps: &ShieldPrivateBumps,
    ) -> Result<()> {
        let facts = pool::spend_facts(spend)?;
        let legs = pool::legs_with_accounts(&facts, pool)?;
        let [(Leg::Deposit(amount), accounts)] = legs.as_slice() else {
            return Err(PrivateEarnError::WrongLegs.into());
        };
        let deposit = Leg::Deposit(*amount).accounts(accounts)?;
        let depositor = deposit.authority.ok_or(PrivateEarnError::WrongLegs)?;
        require!(depositor.is_signer(), PrivateEarnError::WrongLegs);

        let recent = recent_slot(self.slot_hashes.account(), recent)?;
        let text = shield_text(*amount, deposit.mint, depositor.address(), facts.expiry, &recent)?;
        PrivateProof::read(private)?.check(
            text.as_bytes(),
            &facts,
            &self.users,
            self.owner.address(),
            &NO_RECIPIENT,
        )?;

        let ring_seeds: [&[u8]; 2] = [RING_AUTH_SEED, &[bumps.ring_config]];
        let owner_seeds: [&[u8]; 2] = [OWNER_SEED, &[bumps.owner]];

        pool::ring_transact(pool, spend, &[&ring_seeds, &owner_seeds])
    }
}

/// `shield <amount> of <mint> from <depositor>`, then the private suffix.
fn shield_text(
    amount: u64,
    mint: &AccountView,
    depositor: &Address,
    expiry: u64,
    recent: &RecentSlot,
) -> Result<String> {
    let data = mint.try_borrow()?;
    let decimals = *data.get(MINT_DECIMALS).ok_or(PrivateEarnError::WrongLegs)?;
    let address = |address: &Address| base58(&SpecAddress(*address.as_array()));

    Ok(format!(
        "shield {} of {} from {}{}",
        with_decimals(amount.to_string(), Some(decimals)),
        address(mint.address()),
        address(depositor),
        bunker_private_suffix(CLUSTER, expiry, recent)
    ))
}
