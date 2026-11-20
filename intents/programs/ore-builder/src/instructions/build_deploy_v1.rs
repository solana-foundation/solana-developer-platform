//! `deploy`: ORE takes `amount` lamports from the owner for each square of the mask, in the
//! current round. A checkpoint of the miner's last round comes first when ORE requires one.

use alloc::vec::Vec;

use anchor_lang::prelude::*;
use pinocchio::address::Address;
use pinocchio::sysvars::clock::Clock;
use pinocchio::sysvars::rent::Rent;
use pinocchio::sysvars::Sysvar;
use sdp_intents_builder::account::{self, is_uninitialized, read, Slot};
use sdp_intents_builder::programs::SYSTEM;
use sdp_intents_builder::{Build, Meta};

use crate::refusals::{
    Refusal, ALREADY_DEPLOYED, AUTOMATION_ACTIVE, INSUFFICIENT_BALANCE, INVALID_SQUARES, MAX_SPEND_EXCEEDED,
    NOT_A_MINER, NOT_THE_BOARD, ROUND_CLOSED, ZERO_AMOUNT,
};
use crate::state::{BoardV1, MinerHeadV1, MINER_LEN, SQUARES};
use crate::{CONFIG, ENTROPY_PROGRAM, ENTROPY_VAR, ORE_PROGRAM, TREASURY};

const CHECKPOINT: u8 = 2;
const DEPLOY: u8 = 6;
const ROUND_SEED: &[u8] = b"round";
/// The lamports that ORE moves from the owner into a miner that holds no checkpoint fee.
const CHECKPOINT_FEE: u64 = 10_000;

/// The accounts of the implementation, in its order.
#[derive(Accounts)]
pub struct BuildDeployV1 {
    pub owner: UncheckedAccount,
    pub board: UncheckedAccount,
    pub miner: UncheckedAccount,
    pub automation: UncheckedAccount,
    /// The round of the board, which the implementation derives from the board's round id.
    pub round: UncheckedAccount,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct BuildDeployV1Args<'a> {
    pub amount: u64,
    pub squares: &'a [u8],
    pub max_spend: u64,
    pub bumps: &'a [u8],
}

/// What the builder adds once every precondition holds.
struct DeployPlan {
    mask: u32,
    /// The round of a miner that must checkpoint before it deploys.
    checkpoint_round: Option<u64>,
}

pub(crate) fn handler(ctx: &mut Context<BuildDeployV1>, args: BuildDeployV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let mut build = Build::new(ctx.program_id, <BuildDeployV1 as TryAccounts>::HEADER_SIZE, &remaining, args.bumps)?;
    let accounts = &ctx.accounts;
    let slot = Clock::get()?.slot;
    let miner_rent = Rent::get()?.try_minimum_balance(MINER_LEN)?;

    let plan = match plan(accounts, &args, slot, miner_rent) {
        Ok(plan) => plan,
        Err(refusal) => return Ok(build.refuse(refusal.code, refusal.message)?),
    };

    if let Some(round_id) = plan.checkpoint_round {
        let last_round = build.program_address(&[ROUND_SEED, &round_id.to_le_bytes()], &ORE_PROGRAM)?;
        build.instruction(&ORE_PROGRAM, &checkpoint_metas(accounts, &last_round), &[CHECKPOINT])?;
    }

    build.instruction(&ORE_PROGRAM, &deploy_metas(accounts), &deploy_data(args.amount, plan.mask))?;
    build.output(SYSTEM.as_ref());

    Ok(build.finish()?)
}

fn plan(
    accounts: &BuildDeployV1,
    deploy: &BuildDeployV1Args<'_>,
    slot: u64,
    miner_rent: u64,
) -> core::result::Result<DeployPlan, Refusal> {
    if deploy.amount == 0 {
        return Err(ZERO_AMOUNT);
    }

    let mask = square_mask(deploy.squares).ok_or(INVALID_SQUARES)?;
    let board = read::<BoardV1>(&accounts.board).ok_or(NOT_THE_BOARD)?;

    if !board.accepts_deploys_at(slot) {
        return Err(ROUND_CLOSED);
    }

    if !is_uninitialized(&accounts.automation) {
        return Err(AUTOMATION_ACTIVE);
    }

    let miner = match account::slot::<MinerHeadV1>(&accounts.miner) {
        Slot::Uninitialized => None,
        Slot::Initialized(miner) => Some(miner),
        Slot::Foreign => return Err(NOT_A_MINER),
    };

    let current = board.round_id();
    let miner_in_current = miner.as_ref().filter(|miner| miner.round_id() == current);

    if miner_in_current.is_some_and(|miner| deploy.squares.iter().any(|square| miner.deployed_on(*square) > 0)) {
        return Err(ALREADY_DEPLOYED);
    }

    let fee = match &miner {
        Some(miner) if miner.checkpoint_fee() > 0 => 0,
        _ => CHECKPOINT_FEE,
    };
    let rent = if miner.is_some() { 0 } else { miner_rent };
    let spend = deploy
        .amount
        .checked_mul(u64::from(mask.count_ones()))
        .and_then(|deployed| deployed.checked_add(fee))
        .and_then(|charged| charged.checked_add(rent))
        .filter(|spend| *spend <= deploy.max_spend)
        .ok_or(MAX_SPEND_EXCEEDED)?;

    #[allow(clippy::disallowed_methods, reason = "the owner's balance pays the deploy")]
    let balance = accounts.owner.lamports();

    if balance < spend {
        return Err(INSUFFICIENT_BALANCE);
    }

    let checkpoint_round = miner.filter(|miner| miner.owes_checkpoint(current)).map(|miner| miner.round_id());

    Ok(DeployPlan { mask, checkpoint_round })
}

/// The ORE mask of `squares`, or `None` when they are empty, repeat a square, or name one above 24.
fn square_mask(squares: &[u8]) -> Option<u32> {
    if squares.is_empty() {
        return None;
    }

    squares.iter().try_fold(0u32, |mask, square| {
        let bit = (usize::from(*square) < SQUARES).then(|| 1u32.checked_shl(u32::from(*square)))??;

        (mask & bit == 0).then_some(mask | bit)
    })
}

/// The accounts of `checkpoint`, in the order of `process_checkpoint`. The owner signs and is the
/// authority.
fn checkpoint_metas(accounts: &BuildDeployV1, last_round: &Address) -> [Meta; 8] {
    [
        Meta::writable_signer(accounts.owner.address()),
        Meta::writable(accounts.owner.address()),
        Meta::writable(accounts.automation.address()),
        Meta::writable(accounts.board.address()),
        Meta::writable(accounts.miner.address()),
        Meta::writable(last_round),
        Meta::writable(&TREASURY),
        Meta::readonly(&SYSTEM),
    ]
}

/// The accounts of `deploy`, in the order of `process_deploy`, then the two entropy accounts.
fn deploy_metas(accounts: &BuildDeployV1) -> [Meta; 12] {
    [
        Meta::writable_signer(accounts.owner.address()),
        Meta::writable(accounts.owner.address()),
        Meta::writable(accounts.automation.address()),
        Meta::writable(accounts.board.address()),
        Meta::writable(&CONFIG),
        Meta::writable(accounts.miner.address()),
        Meta::writable(accounts.round.address()),
        Meta::writable(&TREASURY),
        Meta::readonly(&SYSTEM),
        Meta::readonly(&ORE_PROGRAM),
        Meta::writable(&ENTROPY_VAR),
        Meta::readonly(&ENTROPY_PROGRAM),
    ]
}

fn deploy_data(amount: u64, mask: u32) -> Vec<u8> {
    [&[DEPLOY][..], &amount.to_le_bytes(), &mask.to_le_bytes()].concat()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mask_sets_one_bit_for_each_square() {
        assert_eq!(square_mask(&[0, 4, 24]), Some(0b1_0000_0000_0000_0000_0001_0001));
    }

    #[test]
    fn a_mask_refuses_empty_repeated_and_unknown_squares() {
        assert_eq!(square_mask(&[]), None);
        assert_eq!(square_mask(&[3, 3]), None);
        assert_eq!(square_mask(&[25]), None);
    }
}
