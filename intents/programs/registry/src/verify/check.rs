//! `check_intent` and `check_intent_after`: `verify_intent` for instructions that a program runs by
//! CPI (`DESIGN.md`, 4.7). A program that signs for a PDA calls `check_intent` with the instructions
//! as data, runs them, then calls `check_intent_after` with the guarded accounts' state from before
//! it ran them. Lighthouse refuses to run under CPI, so `check_intent_after` evaluates the
//! postconditions' guards itself, with the bounds that the Lighthouse assertions encode.
//! `check_intent_message` also returns the intent's part of the message, for a program that acts
//! for a signed message, and `check_intent_digest` returns its SHA-256.
//!
//! The remaining accounts are the implementation's table and the builder's last round
//! (`chain_len`), then the guarded accounts, then any other account that the instructions name.
//! The instructions name each account by its index in them ([`IndexedInstructions`]), and are the
//! built instructions only, so the layout counts no snapshots and no checks. A static or a program
//! recipe is checked. The caller signs for a PDA, so a built signer must be a payer, a signer
//! input, or an account that the builder creates.

use alloc::borrow::ToOwned;
use alloc::string::String;
use alloc::vec::Vec;

use anchor_lang::prelude::*;
use pinocchio::account::Ref;
use pinocchio::cpi::set_return_data;
use sdp_intents_engine::Condition;
use sdp_intents_engine::{Payers, Recipe};
use sdp_intents_lighthouse::{guarded_addresses, Guard, GuardedAccount, Memory, Meta};
use sdp_intents_render::{printable, RenderError, Values};
use sdp_intents_spec::builder::{AccountMetaV1, IndexedInstruction, IndexedInstructions, InstructionHeaderV1};
use sdp_intents_spec::wire::{DocumentKind, PodU16};
use sdp_intents_spec::{Address as SpecAddress, RecipeKind};

use crate::error::RegistryError;
use crate::state::organization::OrganizationV1;
use crate::state::{owned_data, spec_address, version};
use crate::verify::chain::PassedAccounts;
use crate::verify::nested::Witnesses;
use crate::verify::{check_options, program_recipe, refused, registry, resolve, static_recipe, SegmentLayout};

#[derive(Accounts)]
pub struct CheckIntent {
    pub fee_payer: Signer,
    pub rent_payer: UncheckedAccount,
    pub interface_index: UncheckedAccount,
    pub implementation_index: UncheckedAccount,
    pub interface_version: UncheckedAccount,
    pub implementation_version: UncheckedAccount,
}

pub struct CheckArgs<'a> {
    pub intent: &'a [u8],
    pub outputs: &'a [u8],
    pub bumps: &'a [u8],
    pub builder_bumps: &'a [u8],
    pub layout: SegmentLayout,
    pub chain_len: u8,
    pub instructions: &'a [u8],
    /// The witness of each intent output (`nested.rs`), whose accounts end the accounts.
    pub nested: &'a [u8],
}

/// The accounts and the built instructions of a check.
struct Parts<'v> {
    chain: &'v [AccountView],
    guarded: &'v [AccountView],
    built: Vec<IndexedInstruction<'v>>,
}

pub fn check_intent(accounts: &CheckIntent, passed: &[AccountView], args: CheckArgs<'_>) -> Result<()> {
    let interface_data = version::load(accounts.interface_version.account(), DocumentKind::Interface)?;
    let implementation_data = version::load(accounts.implementation_version.account(), DocumentKind::Implementation)?;
    let documents = [version::document(&interface_data)?, version::document(&implementation_data)?];
    let (fee_payer, rent_payer) = payers(accounts);
    let witnesses = Witnesses::split(passed, args.nested)?;
    let payers = Payers { fee: &fee_payer, rent: &rent_payer };
    let recipe = checked(witnesses.own, witnesses.stated_build, &args, documents, payers, accounts)?;
    witnesses.check_stated(&recipe)?;

    witnesses.check(&recipe, args.outputs).map(drop)
}

/// `check_intent`, then the intent's part of the message that a signer reads,
/// `<outcome> || <details>`, as the return data. A program that acts for a signed message compares
/// it with the message. The accounts after the instructions' must hold the mint of each amount
/// and the implementation's organization.
pub fn check_intent_message(accounts: &CheckIntent, passed: &[AccountView], args: CheckArgs<'_>) -> Result<()> {
    set_return_data(checked_part(accounts, passed, args)?.as_bytes());

    Ok(())
}

/// [`check_intent_message`] with the SHA-256 of the part as the return data, which holds at most
/// 1,024 bytes.
pub fn check_intent_digest(accounts: &CheckIntent, passed: &[AccountView], args: CheckArgs<'_>) -> Result<()> {
    set_return_data(&anchor_lang::sha256(checked_part(accounts, passed, args)?.as_bytes()));

    Ok(())
}

fn checked_part(accounts: &CheckIntent, passed: &[AccountView], args: CheckArgs<'_>) -> Result<String> {
    let interface_data = version::load(accounts.interface_version.account(), DocumentKind::Interface)?;
    let implementation_data = version::load(accounts.implementation_version.account(), DocumentKind::Implementation)?;
    let documents = [version::document(&interface_data)?, version::document(&implementation_data)?];
    let (fee_payer, rent_payer) = payers(accounts);
    let witnesses = Witnesses::split(passed, args.nested)?;
    let own = witnesses.own;
    let payers = Payers { fee: &fee_payer, rent: &rent_payer };
    let recipe = checked(own, witnesses.stated_build, &args, documents, payers, accounts)?;
    let intents = witnesses.check(&recipe, args.outputs)?;
    let stated_intent = witnesses.check_stated(&recipe)?;

    let chain = PassedAccounts::borrow(own)?;
    let organization = organization_name(own, &recipe.implementation().id().publisher)?;
    let values = Values {
        recipe: &recipe,
        chain: &chain,
        outputs: args.outputs,
        intents: &intents,
        stated_intent: stated_intent.as_deref(),
    };
    let part = values.message(&organization).map_err(not_rendered)?;

    Ok(part.text())
}

/// The checks of `check_intent`, and the recipe that they resolved.
fn checked<'d>(
    passed: &[AccountView],
    stated_build: &[u8],
    args: &CheckArgs<'d>,
    [interface, implementation]: [&'d [u8]; 2],
    payers: Payers<'d>,
    accounts: &CheckIntent,
) -> Result<Recipe<'d>> {
    let now = u64::try_from(Clock::get()?.unix_timestamp).map_err(|_| RegistryError::IntentExpired)?;
    require!(now <= args.layout.expires_at, RegistryError::IntentExpired);

    let options = check_options(args.intent)?;
    let mut recipe = Recipe::parse_published(interface, implementation, args.intent, payers).map_err(refused)?;
    recipe.state_bumps(args.bumps).map_err(refused)?;
    recipe.state_builder_bumps(args.builder_bumps).map_err(refused)?;
    registry::check_indexes(accounts.interface_index.account(), accounts.implementation_index.account(), &recipe)?;

    let parts = parts(passed, args)?;
    let chain = PassedAccounts::borrow(parts.chain)?;
    resolve(&mut recipe, &chain)?;

    let builder_signers = match recipe.implementation().recipe().map_err(|error| refused(error.into()))? {
        RecipeKind::Static => {
            compare_static(&recipe, &chain, &parts.built, passed)?;
            require!(static_recipe::outputs(&recipe)? == args.outputs, RegistryError::WrongOutputs);

            Vec::new()
        }
        RecipeKind::Program => {
            let hashed = program_recipe::call(&recipe, &chain, accounts.rent_payer.account(), stated_build)?;
            require!(hashed.outputs == args.outputs, RegistryError::WrongOutputs);
            require!(parts.built.len() == hashed.num_instructions, RegistryError::WrongSegmentLayout);

            let section = section(&parts.built, passed)?;
            require!(anchor_lang::sha256(&section) == hashed.instructions_hash, RegistryError::WrongInstructionsHash);
            require!(
                hashed.signers.iter().all(|signer| signs(&parts.built, passed, signer)),
                RegistryError::UnsignedBuilderSigner
            );

            hashed.signers
        }
        _ => return Err(RegistryError::WrongRecipeKind.into()),
    };

    let mut allowed = signer_inputs(&recipe)?;
    allowed.extend([*payers.fee, *payers.rent]);
    allowed.extend(builder_signers);
    check_signers(&parts.built, passed, &allowed)?;
    check_guarded(&parts, passed, payers.fee, options.assertions)?;

    Ok(recipe)
}

/// Each instruction that the engine builds for a static recipe must equal the passed one: the
/// program, each account with its role, and the data, byte for byte.
pub(super) fn compare_static(
    recipe: &Recipe<'_>,
    chain: &PassedAccounts<'_>,
    built: &[IndexedInstruction<'_>],
    passed: &[AccountView],
) -> Result<()> {
    require!(static_recipe::count(recipe)? == built.len(), RegistryError::WrongSegmentLayout);

    recipe.instructions(chain).map_err(refused)?.zip(built).try_for_each(|(expected, actual)| {
        let expected = expected.map_err(refused)?;
        require!(address(passed, actual.program)? == *expected.program, RegistryError::WrongInstruction);
        require!(actual.accounts.len() == expected.accounts_len(), RegistryError::WrongInstruction);

        expected.accounts().zip(actual.accounts).try_for_each(|(account, meta)| {
            let account = account.map_err(refused)?;
            require!(address(passed, meta.account)? == *account.address, RegistryError::WrongInstruction);
            require!(meta.role == u8::from(account.role), RegistryError::WrongInstruction);

            Ok::<(), anchor_lang::Error>(())
        })?;

        let data = expected.data().try_fold(Vec::new(), |mut data, segment| {
            data.extend_from_slice(segment.map_err(refused)?.as_slice());

            Ok::<Vec<u8>, anchor_lang::Error>(data)
        })?;
        require!(data.as_slice() == actual.data, RegistryError::WrongInstruction);

        Ok(())
    })
}

/// The caller signs each instruction for a PDA, so an account that a built instruction names as a
/// signer must be a payer, a signer input, or an account that the builder creates. Otherwise a PDA
/// that no postcondition guards could sign.
fn check_signers(built: &[IndexedInstruction<'_>], passed: &[AccountView], allowed: &[SpecAddress]) -> Result<()> {
    named(built, passed)?.iter().filter(|meta| meta.role.signer()).try_for_each(|meta| {
        require!(allowed.contains(&meta.address), RegistryError::UnexpectedSigner);

        Ok(())
    })
}

/// The address of each required signer input.
fn signer_inputs(recipe: &Recipe<'_>) -> Result<Vec<SpecAddress>> {
    recipe
        .signer_authorities()
        .map_err(refused)?
        .map(|condition| match condition.map_err(refused)? {
            Condition::NoAuthorityChange { owner } => Ok(owner),
            _ => Err(RegistryError::RecipeRefused.into()),
        })
        .collect()
}

/// The name of the organization at `publisher`, from its account among `passed`. The registry
/// creates each organization at the address that its name derives, so the name is its own.
fn organization_name(passed: &[AccountView], publisher: &SpecAddress) -> Result<String> {
    let view = passed.iter().find(|view| view.address().as_ref() == publisher.0).ok_or(RegistryError::BadMessage)?;
    let data = owned_data(view, OrganizationV1::DISCRIMINATOR)?;
    let [name_len] =
        *data.get(ORGANIZATION_NAME_LEN_OFFSET..).and_then(<[u8]>::first_chunk).ok_or(RegistryError::BadMessage)?;
    let start = ORGANIZATION_NAME_LEN_OFFSET.checked_add(1).ok_or(RegistryError::BadMessage)?;
    let end = start.checked_add(usize::from(name_len)).ok_or(RegistryError::BadMessage)?;
    let name = data.get(start..end).ok_or(RegistryError::BadMessage)?;

    Ok(printable(name).map_err(not_rendered)?.to_owned())
}

/// The discriminator, the authority, and the name's hash come before the name's length.
const ORGANIZATION_NAME_LEN_OFFSET: usize = 8 + 32 + 32;

pub(super) fn not_rendered(error: RenderError) -> anchor_lang::Error {
    msg!("check_intent_message: {}", error);

    RegistryError::BadMessage.into()
}

/// The postconditions from `before`, each guarded account's owner, lamports, and data before the
/// caller ran the instructions, to the guarded accounts as they are now.
pub fn check_intent_after(
    accounts: &CheckIntent,
    passed: &[AccountView],
    args: CheckArgs<'_>,
    before: &[u8],
) -> Result<()> {
    let options = check_options(args.intent)?;
    let parts = parts(passed, &args)?;
    let (fee_payer, rent_payer) = payers(accounts);
    check_guarded(&parts, passed, &fee_payer, options.assertions)?;

    if !options.assertions {
        return Ok(());
    }

    let interface_data = version::load(accounts.interface_version.account(), DocumentKind::Interface)?;
    let implementation_data = version::load(accounts.implementation_version.account(), DocumentKind::Implementation)?;
    let payers = Payers { fee: &fee_payer, rent: &rent_payer };
    let mut recipe = Recipe::parse_published(
        version::document(&interface_data)?,
        version::document(&implementation_data)?,
        args.intent,
        payers,
    )
    .map_err(refused)?;
    recipe.state_bumps(args.bumps).map_err(refused)?;
    resolve(&mut recipe, &PassedAccounts::borrow(parts.chain)?)?;

    let before = snapshot(parts.guarded, before)?;
    let data =
        parts.guarded.iter().map(AccountView::try_borrow).collect::<core::result::Result<Vec<Ref<'_, [u8]>>, _>>()?;
    let after: Vec<GuardedAccount<'_>> =
        parts.guarded.iter().zip(&data).map(|(view, data)| guarded(view, data)).collect();
    let guard = Guard {
        recipe: &recipe,
        outputs: args.outputs,
        accounts: &before,
        rent_cap: args.layout.rent_cap,
        memory: NO_MEMORY,
    };

    guard.holds(&after).map_err(|error| {
        msg!("check_intent_after: {}", error);
        RegistryError::PostconditionFailed.into()
    })
}

/// No Lighthouse memory: the guards run in the registry.
pub(super) const NO_MEMORY: Memory = Memory { address: SpecAddress([0; 32]), id: 0, bump: 0 };

fn payers(accounts: &CheckIntent) -> (SpecAddress, SpecAddress) {
    (spec_address(accounts.fee_payer.address()), spec_address(accounts.rent_payer.address()))
}

fn parts<'v>(passed: &'v [AccountView], args: &CheckArgs<'v>) -> Result<Parts<'v>> {
    let layout = &args.layout;
    require!(layout.snapshots == 0 && layout.checks == 0, RegistryError::WrongSegmentLayout);

    let chain_len = usize::from(args.chain_len);
    let guarded_end =
        chain_len.checked_add(usize::from(layout.guarded_accounts)).ok_or(ProgramError::ArithmeticOverflow)?;
    let built = IndexedInstructions::parse(args.instructions)
        .map_err(|_| RegistryError::WrongInstruction)?
        .collect::<core::result::Result<Vec<_>, _>>()
        .map_err(|_| RegistryError::WrongInstruction)?;
    require!(built.len() == usize::from(layout.built), RegistryError::WrongSegmentLayout);

    Ok(Parts {
        chain: passed.get(..chain_len).ok_or(RegistryError::WrongRecipeAccount)?,
        guarded: passed.get(chain_len..guarded_end).ok_or(RegistryError::WrongGuardedAccounts)?,
        built,
    })
}

/// The guarded accounts are the ones that the built instructions can change, as `verify_intent`
/// guards them, and none when the intent turns the assertions off.
fn check_guarded(parts: &Parts<'_>, passed: &[AccountView], fee_payer: &SpecAddress, assertions: bool) -> Result<()> {
    let expected = match assertions {
        true => guarded_addresses(named(&parts.built, passed)?, fee_payer),
        false => Vec::new(),
    };
    let addresses: Vec<_> = parts.guarded.iter().map(|view| spec_address(view.address())).collect();
    require!(addresses == expected, RegistryError::WrongGuardedAccounts);

    Ok(())
}

/// Each guarded account's owner, lamports, a `u16` data length, and its data, in order.
pub(super) fn snapshot<'b>(guarded: &[AccountView], mut bytes: &'b [u8]) -> Result<Vec<GuardedAccount<'b>>> {
    let accounts = guarded
        .iter()
        .map(|view| {
            let (owner, rest) = bytes.split_first_chunk::<32>().ok_or(RegistryError::BadSnapshot)?;
            let (lamports, rest) = rest.split_first_chunk::<8>().ok_or(RegistryError::BadSnapshot)?;
            let (len, rest) = rest.split_first_chunk::<2>().ok_or(RegistryError::BadSnapshot)?;
            let (data, rest) =
                rest.split_at_checked(usize::from(u16::from_le_bytes(*len))).ok_or(RegistryError::BadSnapshot)?;
            bytes = rest;

            Ok(GuardedAccount {
                address: spec_address(view.address()),
                owner: SpecAddress(*owner),
                lamports: u64::from_le_bytes(*lamports),
                data,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    require!(bytes.is_empty(), RegistryError::BadSnapshot);

    Ok(accounts)
}

pub(super) fn guarded<'d>(view: &AccountView, data: &'d [u8]) -> GuardedAccount<'d> {
    GuardedAccount {
        address: spec_address(view.address()),
        owner: spec_address(view.owner()),
        lamports: view.lamports(),
        data,
    }
}

fn address(passed: &[AccountView], index: u8) -> Result<SpecAddress> {
    passed
        .get(usize::from(index))
        .map(|view| spec_address(view.address()))
        .ok_or(RegistryError::WrongInstruction.into())
}

/// The instructions in the layout of the builder's instruction section.
pub(super) fn section(built: &[IndexedInstruction<'_>], passed: &[AccountView]) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();

    for instruction in built {
        let header = InstructionHeaderV1 {
            program: address(passed, instruction.program)?,
            num_accounts: u8::try_from(instruction.accounts.len()).map_err(|_| RegistryError::WrongInstruction)?,
            data_len: PodU16::new(u16::try_from(instruction.data.len()).map_err(|_| RegistryError::WrongInstruction)?),
        };
        bytes.extend_from_slice(bytemuck::bytes_of(&header));

        for meta in instruction.accounts {
            let account = address(passed, meta.account)?;
            bytes.extend_from_slice(bytemuck::bytes_of(&AccountMetaV1 { address: account, role: meta.role }));
        }

        bytes.extend_from_slice(instruction.data);
    }

    Ok(bytes)
}

fn signs(built: &[IndexedInstruction<'_>], passed: &[AccountView], signer: &SpecAddress) -> bool {
    built.iter().flat_map(|instruction| instruction.accounts).any(|meta| {
        meta.role().is_ok_and(|role| role.signer())
            && address(passed, meta.account).is_ok_and(|account| account == *signer)
    })
}

fn named(built: &[IndexedInstruction<'_>], passed: &[AccountView]) -> Result<Vec<Meta>> {
    built
        .iter()
        .flat_map(|instruction| instruction.accounts)
        .map(|meta| {
            let role = meta.role().map_err(|_| RegistryError::WrongInstruction)?;

            Ok(Meta { address: address(passed, meta.account)?, role })
        })
        .collect()
}
