//! `remember_guards` and `check_guards`: the guards of an intent that a stored transaction holds,
//! such as a multisig's (`sdp_intents_lighthouse::HeldGuards`). They run under CPI, where Lighthouse
//! refuses to run, and between them the stored transaction runs the intent's instructions.
//!
//! These calls do not check that the instructions between them are the intent's. The registry checks
//! that when a member votes on the stored transaction or proposes it (`nested.rs`).

use alloc::vec::Vec;

use anchor_lang::prelude::*;
use pinocchio::account::Ref;
use sdp_intents_engine::{Payers, Recipe};
use sdp_intents_lighthouse::{Guard, GuardedAccount, HELD_GUARDS_SEED};
use sdp_intents_spec::wire::DocumentKind;

use crate::error::RegistryError;
use crate::state::held::{HeldGuardsV1, FIXED_LEN};
use crate::state::{close, owned_data, spec_address, version};
use crate::verify::chain::PassedAccounts;
use crate::verify::check::{guarded, snapshot, NO_MEMORY};
use crate::verify::{refused, resolve};

/// The guards read no byte past a token account's Token-2022 account type, at 165
/// (`crates/lighthouse/src/guards.rs`). A guarded account can be far larger.
const GUARDED_PREFIX: usize = 166;

#[derive(Accounts)]
pub struct HeldGuardAccounts {
    #[account(mut)]
    pub payer: Signer,
    #[account(mut, seeds = [HELD_GUARDS_SEED, payer.address().as_ref()], bump)]
    pub memory: UncheckedAccount,
    pub system_program: Program<System>,
    pub interface_version: UncheckedAccount,
    pub implementation_version: UncheckedAccount,
}

/// The arguments of both calls.
pub struct HeldGuardArgs<'a> {
    pub intent: &'a [u8],
    pub outputs: &'a [u8],
    pub bumps: &'a [u8],
}

/// Creates the payer's memory account, then writes each guarded account's state to it. The payer's
/// own state is the one after it funds the memory account.
/// The data is the same as `check_guards`'s, which reads it.
pub fn remember_guards(
    accounts: &HeldGuardAccounts,
    bump: u8,
    passed: &[AccountView],
    _args: HeldGuardArgs<'_>,
) -> Result<()> {
    let guarded_accounts = split(accounts, passed)?.guarded;
    let snapshot_len = guarded_accounts.iter().try_fold(0usize, |total, view| {
        let prefix = view.data_len().min(GUARDED_PREFIX);

        total.checked_add(32 + 8 + 2).and_then(|total| total.checked_add(prefix))
    });
    let space = snapshot_len.and_then(|len| len.checked_add(FIXED_LEN)).ok_or(ProgramError::ArithmeticOverflow)?;

    let seeds: [&[u8]; 3] = [HELD_GUARDS_SEED, accounts.payer.address().as_ref(), &[bump]];
    anchor_lang::create_account_signed(accounts.payer.account(), accounts.memory.account(), space, &crate::ID, &seeds)?;

    let snapshot = guarded_accounts.iter().try_fold(Vec::with_capacity(space), |mut bytes, view| {
        let data = view.try_borrow()?;
        let prefix = data.get(..GUARDED_PREFIX).unwrap_or(&data);
        bytes.extend_from_slice(view.owner().as_ref());
        bytes.extend_from_slice(&view.lamports().to_le_bytes());
        bytes.extend_from_slice(
            &u16::try_from(prefix.len()).map_err(|_| ProgramError::ArithmeticOverflow)?.to_le_bytes(),
        );
        bytes.extend_from_slice(prefix);

        Ok::<Vec<u8>, ProgramError>(bytes)
    })?;

    let mut memory = *accounts.memory.account();
    let mut data = memory.try_borrow_mut()?;
    let header = [HeldGuardsV1::DISCRIMINATOR, accounts.payer.address().as_ref()].concat();
    data.get_mut(..FIXED_LEN).ok_or(RegistryError::WrongAccount)?.copy_from_slice(&header);
    data.get_mut(FIXED_LEN..).ok_or(RegistryError::WrongAccount)?.copy_from_slice(&snapshot);

    Ok(())
}

/// Evaluates the guards from the remembered state to the guarded accounts now, then closes the
/// memory account to the payer. The payer's rent allowance is the rent of each guarded account that
/// held no lamports before and holds some now.
pub fn check_guards(accounts: &HeldGuardAccounts, passed: &[AccountView], args: HeldGuardArgs<'_>) -> Result<()> {
    let parts = split(accounts, passed)?;
    let payer = spec_address(accounts.payer.address());
    let interface_data = version::load(accounts.interface_version.account(), DocumentKind::Interface)?;
    let implementation_data = version::load(accounts.implementation_version.account(), DocumentKind::Implementation)?;
    let mut recipe = Recipe::parse_published(
        version::document(&interface_data)?,
        version::document(&implementation_data)?,
        args.intent,
        Payers { fee: &payer, rent: &payer },
    )
    .map_err(refused)?;
    recipe.state_bumps(args.bumps).map_err(refused)?;
    resolve(&mut recipe, &PassedAccounts::borrow(parts.table)?)?;

    let memory_data = owned_data(accounts.memory.account(), HeldGuardsV1::DISCRIMINATOR)?;
    let before = snapshot(parts.guarded, memory_data.get(FIXED_LEN..).ok_or(RegistryError::BadSnapshot)?)?;
    let data =
        parts.guarded.iter().map(AccountView::try_borrow).collect::<core::result::Result<Vec<Ref<'_, [u8]>>, _>>()?;
    let after: Vec<GuardedAccount<'_>> =
        parts.guarded.iter().zip(&data).map(|(view, data)| guarded(view, data)).collect();

    let rent = Rent::get()?;
    let mut created = before.iter().zip(&after).filter(|(before, after)| before.lamports == 0 && after.lamports > 0);
    let rent_cap =
        created.try_fold(0u64, |total, (_, after)| total.checked_add(rent.try_minimum_balance(after.data.len()).ok()?));
    let rent_cap = rent_cap.ok_or(ProgramError::ArithmeticOverflow)?;

    let guard = Guard { recipe: &recipe, outputs: args.outputs, accounts: &before, rent_cap, memory: NO_MEMORY };
    guard.holds(&after).map_err(|error| {
        msg!("check_guards: {}", error);
        RegistryError::PostconditionFailed
    })?;

    drop(data);
    drop(memory_data);
    let mut memory = *accounts.memory.account();
    let mut payer_view = *accounts.payer.account();

    close(&mut memory, &mut payer_view)
}

/// The implementation's account table, then the guarded accounts.
struct Parts<'v> {
    table: &'v [AccountView],
    guarded: &'v [AccountView],
}

fn split<'v>(accounts: &HeldGuardAccounts, passed: &'v [AccountView]) -> Result<Parts<'v>> {
    let implementation_data = version::load(accounts.implementation_version.account(), DocumentKind::Implementation)?;
    let implementation = sdp_intents_spec::Implementation::parse_published(version::document(&implementation_data)?)
        .map_err(|error| refused(error.into()))?;
    let table_len = implementation.accounts().map_err(|error| refused(error.into()))?.len();
    let (table, guarded) = passed.split_at_checked(table_len).ok_or(RegistryError::WrongRecipeAccount)?;

    Ok(Parts { table, guarded })
}
