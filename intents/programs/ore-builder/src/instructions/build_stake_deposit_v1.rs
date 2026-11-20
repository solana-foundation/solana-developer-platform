//! `stake deposit`: ORE Stake moves `amount` ORE from the owner's token account into its stake
//! account. A first deposit opens the stake account and its token account, and the rent payer
//! funds both. A later deposit names the owner as its payer, because the planner refuses an
//! instruction that names the rent payer and creates nothing.
//!
//! - ORE Stake sets the auto-compound fee of the stake account on every deposit. The builder passes
//!   the fee that the account holds, so a deposit does not turn auto-compounding off.
//! - ORE Stake deposits less than `amount` when the owner holds less. The builder refuses that.

use alloc::vec::Vec;

use anchor_lang::prelude::*;
use sdp_intents_builder::account::{is_uninitialized, slot, Slot};
use sdp_intents_builder::payer::{payer_for, OreStake};
use sdp_intents_builder::programs::{ASSOCIATED_TOKEN, SYSTEM, TOKEN};
use sdp_intents_builder::token::token_account_amount;
use sdp_intents_builder::{Build, Meta};

use crate::refusals::{Refusal, INSUFFICIENT_ORE, NOT_A_STAKE, ZERO_AMOUNT};
use crate::state::StakeHeadV1;
use crate::{ORE_MINT, STAKE_PROGRAM, STAKE_TREASURY, STAKE_VESTING};

const DEPOSIT: u8 = 10;
/// The lamports that the payer adds to the auto-compound reserve. The rent payer can sign as the
/// payer, so it adds none.
const COMPOUND_FEE_DEPOSIT: u64 = 0;

/// What the builder adds once every precondition holds.
struct DepositPlan {
    compound_fee: u64,
    opens_accounts: bool,
}

/// The accounts of `ore.com/ore.stake.deposit`, in its order.
#[derive(Accounts)]
pub struct BuildStakeDepositV1 {
    pub owner: UncheckedAccount,
    pub owner_ore: UncheckedAccount,
    pub stake: UncheckedAccount,
    pub stake_ore: UncheckedAccount,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct BuildStakeDepositV1Args<'a> {
    pub amount: u64,
    pub bumps: &'a [u8],
}

pub(crate) fn handler(ctx: &mut Context<BuildStakeDepositV1>, args: BuildStakeDepositV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let mut build =
        Build::new(ctx.program_id, <BuildStakeDepositV1 as TryAccounts>::HEADER_SIZE, &remaining, args.bumps)?;
    let accounts = &ctx.accounts;

    let held = token_account_amount(&accounts.owner_ore)?;
    let plan = match plan(accounts, args.amount, held) {
        Ok(plan) => plan,
        Err(refusal) => return Ok(build.refuse(refusal.code, refusal.message)?),
    };

    let payer = match plan.opens_accounts {
        true => Meta::writable_signer(&payer_for::<OreStake>()),
        false => Meta::writable_signer(accounts.owner.address()),
    };

    build.instruction(
        &STAKE_PROGRAM,
        &deposit_metas(accounts, payer),
        &deposit_data(args.amount, plan.compound_fee),
    )?;

    Ok(build.finish()?)
}

/// The auto-compound fee of the owner's stake account, and whether the deposit opens accounts. A
/// stake account that does not exist yet has no fee.
fn plan(accounts: &BuildStakeDepositV1, amount: u64, held: Option<u64>) -> core::result::Result<DepositPlan, Refusal> {
    if amount == 0 {
        return Err(ZERO_AMOUNT);
    }

    if held.is_none_or(|held| held < amount) {
        return Err(INSUFFICIENT_ORE);
    }

    let opens_accounts = is_uninitialized(&accounts.stake_ore);

    let stake = match slot::<StakeHeadV1>(&accounts.stake) {
        Slot::Uninitialized => return Ok(DepositPlan { compound_fee: 0, opens_accounts: true }),
        Slot::Initialized(stake) => stake,
        Slot::Foreign => return Err(NOT_A_STAKE),
    };

    match stake.authority() == *accounts.owner.address() {
        true => Ok(DepositPlan { compound_fee: stake.compound_fee(), opens_accounts }),
        false => Err(NOT_A_STAKE),
    }
}

/// The accounts of `deposit`, in the order of `process_deposit`.
fn deposit_metas(accounts: &BuildStakeDepositV1, payer: Meta) -> [Meta; 12] {
    [
        Meta::writable_signer(accounts.owner.address()),
        payer,
        Meta::readonly(&ORE_MINT),
        Meta::writable(accounts.owner_ore.address()),
        Meta::writable(accounts.stake.address()),
        Meta::writable(accounts.stake_ore.address()),
        Meta::writable(&STAKE_TREASURY),
        Meta::writable(&STAKE_VESTING),
        Meta::readonly(&SYSTEM),
        Meta::readonly(&TOKEN),
        Meta::readonly(&ASSOCIATED_TOKEN),
        Meta::readonly(&STAKE_PROGRAM),
    ]
}

fn deposit_data(amount: u64, compound_fee: u64) -> Vec<u8> {
    [&[DEPOSIT][..], &amount.to_le_bytes(), &compound_fee.to_le_bytes(), &COMPOUND_FEE_DEPOSIT.to_le_bytes()].concat()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_deposit_data_has_the_layout_of_a_mainnet_deposit() {
        // The data of mainnet transaction 5M3Rx9pcfwBFi8cx8wkzAQZQDja5krC9W1rsA5GpKN2NqHxdrq4aCmMCoJm8spqGxGBdVjqaDYEE2tuPFYnCbtJe.
        let mainnet = [[0x0a, 0xf9, 0x65, 0xc1, 0x7d, 0x01].as_slice(), &[0; 19]].concat();

        assert_eq!(deposit_data(6_404_793_849, 0), mainnet);
    }

    /// The builder library states ORE Stake's funder slot: the payer of a deposit.
    #[test]
    fn the_funder_slot_is_the_payer_of_a_deposit() {
        use sdp_intents_builder::payer::{takes_payer, PayerProgram};

        assert_eq!(OreStake::ID, STAKE_PROGRAM);
        assert!(takes_payer::<OreStake>(&[DEPOSIT], 1));
        assert!(!takes_payer::<OreStake>(&[DEPOSIT], 0));
    }
}
