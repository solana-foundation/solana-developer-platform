//! `verify_intent`: proves in the transaction that its segment is what the implementation builds for the
//! intent, guarded by the assertions of its postconditions, so a signer needs only the transaction
//! bytes. [`position`] gives where the segment is.
//!
//! The accounts are the instructions sysvar, the fee payer, the rent payer, the two indexes, the
//! two version accounts, every account of the implementation's account table in order, for a program
//! recipe the accounts of the builder's last `MoreAccounts` round, then the guarded accounts, and
//! for a flow's step, last, the flow's implementation version and its two indexes.
//!
//! The data is the intent in binary form, the builder's role of each account of its instructions
//! for a program recipe, the interface's outputs, the bump of each program address of the implementation,
//! the bumps of a builder's program addresses, and the [`SegmentLayout`]. A static recipe holds
//! no roles, because `verify_intent` builds its instructions itself. A remote recipe holds the roles
//! that its endpoint stated, and [`remote_recipe`] checks what holds for any instructions.
//!
//! The outputs and the counts of the layout are what a signer reads to render the message and to
//! find the segment, so `verify_intent` refuses any that differ from what it derives. An intent
//! output also needs its witness ([`nested`]), whose accounts end the accounts.

mod assertions;
mod chain;
mod check;
mod nested;
mod position;
mod program_recipe;
mod registry;
mod remote_recipe;
mod roles;
mod stated;
mod stated_build;
mod static_recipe;
mod witness_flow;

use alloc::vec::Vec;
use core::ops::Range;

use anchor_lang::prelude::*;
use sdp_intents_engine::{EngineError, Payers, Recipe, Resolution};
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::{AccountRole, Intent, IntentOptions, RecipeKind};

use crate::error::RegistryError;
use crate::instructions::{VerifyArgs, VerifyIntent};
use crate::state::{spec_address, version};
use assertions::SegmentAssertions;
use chain::PassedAccounts;
use position::BuiltSpan;
use roles::{CheckedRoles, SpanPayers};

pub use check::*;

/// The rent cap, the counts of the accounts and the instructions of the segment, and the expiry.
#[derive(Clone, Copy, Debug, PartialEq, Eq, AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct SegmentLayout {
    /// The most that the rent payer spends on new accounts in the segment.
    pub rent_cap: u64,
    /// The guarded accounts, which end the accounts of the instruction.
    pub guarded_accounts: u8,
    pub snapshots: u8,
    pub built: u8,
    /// The assertions and the close of memory.
    pub checks: u8,
    /// The Unix time after which `verify_intent` refuses to run. The message shows it, so a signer
    /// knows how long the signed transaction can land.
    pub expires_at: u64,
}

pub fn verify_intent(accounts: &VerifyIntent, passed: &[AccountView], args: VerifyArgs<'_>) -> Result<()> {
    let witnesses = nested::Witnesses::split(passed, args.nested)?;
    let passed = witnesses.own;
    let sysvar = &accounts.instructions;
    position::check_top_level(sysvar)?;

    check_unexpired(args.layout.expires_at)?;

    let options = check_options(args.intent)?;

    let interface = accounts.interface_version.document()?;
    let implementation = accounts.implementation_version.document()?;

    let fee_payer = spec_address(accounts.fee_payer.address());
    let rent_payer = spec_address(accounts.rent_payer.address());
    let payers = Payers { fee: &fee_payer, rent: &rent_payer };

    let bumps = StatedBumps { implementation: args.bumps, builder: args.builder_bumps };
    let mut recipe = stated_recipe([&interface, &implementation], args.intent, payers, bumps)?;
    registry::check_indexes(
        &accounts.interface_index,
        &accounts.implementation_index,
        registry::DocumentIds::of(&recipe),
    )?;

    let layout = args.layout;
    let flow_accounts = if args.flow.is_empty() { 0 } else { FLOW_ACCOUNTS };
    let implementation_len = passed
        .len()
        .checked_sub(usize::from(layout.guarded_accounts))
        .and_then(|len| len.checked_sub(flow_accounts))
        .ok_or(RegistryError::WrongGuardedAccounts)?;
    let (implementation, rest) = passed.split_at(implementation_len);
    let (guarded, flow_accounts) = rest.split_at(usize::from(layout.guarded_accounts));
    let blanked = recipe.private_inputs().map_err(refused)?;
    check_flow(args.flow, flow_accounts, args.intent, payers, blanked)?;
    let chain = PassedAccounts::borrow(implementation)?;
    resolve(&mut recipe, &chain)?;

    let signer_inputs = recipe.present_signer_inputs().map_err(refused)?;
    let signer_inputs = signer_inputs.collect::<core::result::Result<Vec<_>, _>>().map_err(refused)?;
    let guarded_payers: Vec<_> =
        [fee_payer, rent_payer].into_iter().filter(|payer| !signer_inputs.contains(payer)).collect();

    let first = position::first_after(sysvar)?;
    let snapshots = position::span(sysvar, first, usize::from(layout.snapshots))?;
    let ends = SegmentEnds { options, recipe: &recipe, guarded, layout, snapshots };

    // A read lands nothing, so no transaction verifies one.
    require!(!recipe.interface().is_read(), RegistryError::WrongRecipeKind);

    let verified = match recipe.implementation().recipe().map_err(|error| refused(error.into()))? {
        RecipeKind::Static => {
            require!(args.builder_roles.is_empty(), RegistryError::WrongBuilderRoles);

            require!(static_recipe::outputs(&recipe)? == args.outputs, RegistryError::WrongOutputs);

            let built = ends.built(sysvar, static_recipe::count(&recipe)?)?;
            let compared = static_recipe::compare(&recipe, &chain, sysvar, built.range())?;
            let roles = CheckedRoles::check(sysvar, &built, SpanPayers::of_written_recipe(payers.fee), compared.named)?;

            ends.end(sysvar, &roles, args.outputs, &built)
        }
        RecipeKind::Program => {
            let hashed = program_recipe::call(&recipe, &chain, accounts.rent_payer.account(), witnesses.stated_build)?;
            require!(hashed.outputs == args.outputs, RegistryError::WrongOutputs);

            let built = ends.built(sysvar, hashed.num_instructions)?;
            program_recipe::verify(&hashed, sysvar, args.builder_roles, built.range())?;

            let named = position::named(sysvar, built.range(), builder_roles(args.builder_roles)?.into_iter())?;
            let roles = CheckedRoles::check(sysvar, &built, SpanPayers::of_written_recipe(payers.fee), named)?;

            ends.end(sysvar, &roles, args.outputs, &built)
        }
        // A shielded spend is built by the spender's client, so it is checked as a remote recipe's
        // instructions are: only the programs of `invokesOnly`, and the assertions.
        RecipeKind::Remote | RecipeKind::Shielded => {
            require!(options.assertions, RegistryError::RemoteNeedsAssertions);
            remote_recipe::check_outputs(&recipe, args.outputs)?;

            let built = ends.built(sysvar, usize::from(layout.built))?;
            remote_recipe::check_programs(&recipe, sysvar, built.range())?;

            let named = position::named(sysvar, built.range(), builder_roles(args.builder_roles)?.into_iter())?;
            require!(named.len() == args.builder_roles.len(), RegistryError::WrongBuilderRoles);
            let span_payers = SpanPayers::of_planned_span(payers.fee, &guarded_payers);
            let roles = CheckedRoles::check(sysvar, &built, span_payers, named)?;

            ends.end(sysvar, &roles, args.outputs, &built)
        }
        RecipeKind::RemoteTransaction | RecipeKind::Flow | RecipeKind::Read | RecipeKind::RemoteOutputs => {
            Err(RegistryError::WrongRecipeKind.into())
        }
    };
    verified.map(drop)?;
    witnesses.check_stated(&recipe, &[])?;

    witnesses.check(&recipe, args.outputs, &[]).map(drop)
}

/// What the end of a segment depends on besides its built instructions.
struct SegmentEnds<'v, 'a> {
    options: IntentOptions,
    recipe: &'v Recipe<'a>,
    guarded: &'v [AccountView],
    layout: SegmentLayout,
    snapshots: Range<usize>,
}

impl SegmentEnds<'_, '_> {
    /// The built span after the snapshots. `len` comes from the implementation or the builder, and the
    /// layout must state it.
    fn built(&self, sysvar: &SysvarInstructions, len: usize) -> Result<BuiltSpan> {
        require!(usize::from(self.layout.built) == len, RegistryError::WrongSegmentLayout);

        let memory =
            assertions::memory(sysvar, &self.snapshots)?.map(|memory| Address::new_from_array(memory.address.0));

        BuiltSpan::new(sysvar, self.snapshots.end, len, memory.as_ref())
    }

    /// The position after the segment: after the assertions, or after the built instructions when
    /// the intent turns assertions off.
    fn end(
        &self,
        sysvar: &SysvarInstructions,
        roles: &CheckedRoles,
        outputs: &[u8],
        built: &BuiltSpan,
    ) -> Result<usize> {
        let built = built.range();

        if !self.options.assertions {
            require!(self.guarded.is_empty(), RegistryError::WrongGuardedAccounts);

            let layout = self.layout;
            require!(layout.snapshots == 0 && layout.checks == 0, RegistryError::WrongSegmentLayout);

            return Ok(built.end);
        }

        let assertions = SegmentAssertions {
            sysvar,
            recipe: self.recipe,
            outputs,
            roles,
            guarded: self.guarded,
            rent_cap: self.layout.rent_cap,
            snapshots: self.snapshots.clone(),
            built,
        };
        let end = assertions.verify()?;
        let checks = end.checked_sub(built.end).ok_or(ProgramError::ArithmeticOverflow)?;
        require!(usize::from(self.layout.checks) == checks, RegistryError::WrongSegmentLayout);

        Ok(end)
    }
}

fn builder_roles(roles: &[u8]) -> Result<Vec<AccountRole>> {
    roles.iter().map(|role| AccountRole::try_from(*role).map_err(|_| RegistryError::WrongBuilderRoles.into())).collect()
}

/// Refuses after `expires_at`, in Unix seconds.
fn check_unexpired(expires_at: u64) -> Result<()> {
    let now = u64::try_from(Clock::get()?.unix_timestamp).map_err(|_| RegistryError::IntentExpired)?;
    require!(now <= expires_at, RegistryError::IntentExpired);

    Ok(())
}

/// The bumps that the caller states: the implementation's program addresses, then the builder's.
#[derive(Clone, Copy)]
struct StatedBumps<'b> {
    implementation: &'b [u8],
    builder: &'b [u8],
}

/// The recipe of the published `[interface, implementation]` for `intent`, with the stated bumps.
fn stated_recipe<'d>(
    [interface, implementation]: [&'d [u8]; 2],
    intent: &'d [u8],
    payers: Payers<'d>,
    bumps: StatedBumps<'_>,
) -> Result<Recipe<'d>> {
    let mut recipe = Recipe::parse_published(interface, implementation, intent, payers).map_err(refused)?;
    recipe.state_bumps(bumps.implementation).map_err(refused)?;
    recipe.state_builder_bumps(bumps.builder).map_err(refused)?;

    Ok(recipe)
}

fn check_options(intent: &[u8]) -> Result<IntentOptions> {
    let options = Intent::parse(intent).and_then(|intent| intent.options()).map_err(|error| refused(error.into()))?;
    require!(options.verify_intent, RegistryError::VerificationOff);

    Ok(options)
}

/// The accounts of a flow context: the flow's implementation version, then its interface's and its
/// implementation's indexes.
const FLOW_ACCOUNTS: usize = 3;

/// A flow context is a step's position and the flow's intent. The flow's implementation version
/// and its indexes are the last accounts, and the flow must name this intent as its step at that
/// position, with the inputs that it binds. A version account that the registry owns holds the
/// document of its id, so matching the flow intent's id is enough. The flow's implementation must
/// be approved, as a step's is: a step of an unapproved flow runs only what that flow binds.
/// `blanked` is the step's private inputs, which its intent holds blanked.
fn check_flow(
    flow: &[u8],
    flow_accounts: &[AccountView],
    intent: &[u8],
    payers: Payers<'_>,
    blanked: u64,
) -> Result<()> {
    let Some((&position, flow_intent)) = flow.split_first() else { return Ok(()) };
    let [version_account, interface_index, implementation_index] =
        flow_accounts.first_chunk::<FLOW_ACCOUNTS>().ok_or(RegistryError::WrongAccount)?;
    let flow_intent = Intent::parse(flow_intent).map_err(|error| refused(error.into()))?;
    let ids =
        registry::DocumentIds { interface: flow_intent.interface(), implementation: flow_intent.implementation() };
    registry::check_passed_indexes(interface_index, implementation_index, ids)?;

    let data = version::load(version_account, DocumentKind::Implementation)?;
    let binding = sdp_intents_spec::StepBinding {
        flow: sdp_intents_spec::Implementation::parse_published(version::document(&data)?)
            .map_err(|error| refused(error.into()))?,
        flow_intent,
        step: position & !sdp_intents_spec::RECOVERY_BIT,
        recovery: position & sdp_intents_spec::RECOVERY_BIT != 0,
        fee_payer: payers.fee,
        rent_payer: payers.rent,
        blanked,
    };
    let step_intent = Intent::parse(intent).map_err(|error| refused(error.into()))?;

    sdp_intents_spec::check_step_binding(&binding, &step_intent).map_err(|_| RegistryError::NotTheFlowStep.into())
}

/// One `resolve` completes, because every account is in the instruction. Each resolved address
/// must be the account at its place in the implementation's table.
fn resolve(recipe: &mut Recipe<'_>, chain: &PassedAccounts<'_>) -> Result<()> {
    if let Resolution::Missing(_) = recipe.resolve(chain).map_err(refused)? {
        return Err(RegistryError::WrongRecipeAccount.into());
    }

    let table_len = recipe.implementation().accounts().map_err(|error| refused(error.into()))?.len();
    let program_recipe =
        recipe.implementation().recipe().map_err(|error| refused(error.into()))? == RecipeKind::Program;
    let passed = chain.views.len();

    require!(passed == table_len || (program_recipe && passed > table_len), RegistryError::WrongRecipeAccount);

    let matches = (0u8..)
        .zip(chain.views.iter().take(table_len))
        .all(|(account, view)| recipe.address(account).is_some_and(|address| view.address().as_ref() == address.0));

    require!(matches, RegistryError::WrongRecipeAccount);

    Ok(())
}

/// The engine's reason goes to the log, and the instruction fails with `RecipeRefused`.
pub(crate) fn refused(error: EngineError) -> anchor_lang::Error {
    msg!("verify_intent: {}", error);

    RegistryError::RecipeRefused.into()
}
