//! `shield_private`: a public deposit into a new note of a bunker owner. The pool lets a note carry
//! the owner's mark only when its owner signs, so the shared PDA signs, after the proof. The text
//! names the deposit, and the spend may hold no other leg, so a page cannot pay any of it elsewhere.
//!
//! The remaining accounts are the pool's, in its order.

use alloc::format;
use alloc::string::{String, ToString};

use anchor_lang::prelude::*;
use sdp_intents_bunker_text::{bunker_private_suffix, RecentSlot};
use sdp_intents_inner_intent::SLOT_HASHES;
use sdp_intents_render::{base58, with_decimals};
use sdp_intents_spec::Address as SpecAddress;

use crate::error::PrivateEarnError;
use crate::pool::{self, Leg, LegWithAccounts};
use crate::private::proof::{PrivateProof, NO_RECIPIENT};
use crate::private::{recent_slot, CLUSTER, OWNER_SEED};
use crate::state::{Users, USERS_SEED};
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
    pub users: Users,
    #[account(address = SLOT_HASHES @ PrivateEarnError::WrongAccount)]
    pub slot_hashes: UncheckedAccount,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct ShieldPrivateArgs<'a> {
    pub spend: &'a [u8],
    /// The spend's proof, the user tree's root, and the recovery records.
    pub private: &'a [u8],
    /// The slot that the text names.
    pub recent: u64,
}

impl ShieldPrivate {
    pub fn handler(ctx: &mut Context<Self>, args: &ShieldPrivateArgs<'_>) -> Result<()> {
        let pool = ctx.remaining_accounts();
        let accounts = &ctx.accounts;

        let facts = pool::spend_facts(args.spend)?;
        let legs = pool::legs_with_accounts(&facts, &pool)?;
        let [LegWithAccounts { leg: Leg::Deposit(amount), accounts: leg_accounts }] = legs.as_slice() else {
            return Err(PrivateEarnError::WrongLegs.into());
        };
        let deposit = Leg::Deposit(*amount).accounts(leg_accounts)?;
        let depositor = deposit.authority.ok_or(PrivateEarnError::WrongLegs)?;
        require!(depositor.is_signer(), PrivateEarnError::WrongLegs);

        let recent = recent_slot(accounts.slot_hashes.account(), args.recent)?;
        let text = shield_text(*amount, deposit.mint, depositor.address(), facts.expiry, &recent)?;
        PrivateProof::read(args.private)?.check(
            text.as_bytes(),
            &facts,
            &accounts.users,
            accounts.owner.address(),
            &NO_RECIPIENT,
        )?;

        let ring_seeds: [&[u8]; 2] = [RING_AUTH_SEED, &[ctx.bumps.ring_config]];
        let owner_seeds: [&[u8]; 2] = [OWNER_SEED, &[ctx.bumps.owner]];

        pool::ring_transact(&pool, args.spend, &[&ring_seeds, &owner_seeds])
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
