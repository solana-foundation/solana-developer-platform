//! The witness of a flow whose steps one stored transaction holds, such as a multisig proposal of a
//! stated flow. Each step is checked as a witness is, against its slice of the instructions, and must
//! be the flow's step at its position with the inputs that the flow binds. The message is the flow's
//! outcome, then each step's.
//!
//! allow-verbose: the planner writes these bytes (`crates/planner/src/witness.rs`).
//!
//! The witness's own fields hold the flow: its intent, its two indexes and two versions, no chain, no
//! outputs, and no bumps. Its `steps` hold, for each step, the position in the accounts after the
//! versions of the step's two indexes and two versions, the position and the length of its chain,
//! and its count of instructions, one byte each, then its intent, its outputs, its bumps, and its
//! builder's bumps, each a `Vec<u8>`. A step's intent is its exact versions when it derives from the
//! flow, or else the whole intent (`sdp_intents_spec::builder::StepIntent::read_tagged`).

use alloc::string::String;
use alloc::vec::Vec;

use anchor_lang::prelude::*;
use sdp_intents_engine::{Payers, Recipe};
use sdp_intents_render::{stated_step_intent, Column, Name, Values};
use sdp_intents_spec::builder::{IndexedInstruction, StepIntent};
use sdp_intents_spec::wire::{DocumentKind, NO_CONDITION};
use sdp_intents_spec::RecipeKind;

use crate::error::RegistryError;
use crate::state::{spec_address, version};
use crate::verify::chain::PassedAccounts;
use crate::verify::check::not_rendered;
use crate::verify::nested::{Part, StepOf};
use crate::verify::{refused, registry};

pub(crate) fn check(
    flow: &Part<'_>,
    steps: &[u8],
    built: &[IndexedInstruction<'_>],
    accounts: &[AccountView],
    rent_payer: &AccountView,
    names: &[Name],
) -> Result<String> {
    let [interface_index, implementation_index, interface_version, implementation_version] = flow.fixed;
    let bare =
        flow.chain.is_empty() && flow.outputs.is_empty() && flow.bumps.is_empty() && flow.builder_bumps.is_empty();
    require!(bare, RegistryError::WrongWitness);

    let payer = spec_address(rent_payer.address());
    let interface_data = version::load(interface_version, DocumentKind::Interface)?;
    let implementation_data = version::load(implementation_version, DocumentKind::Implementation)?;
    let recipe = Recipe::parse_published(
        version::document(&interface_data)?,
        version::document(&implementation_data)?,
        flow.intent,
        Payers { fee: &payer, rent: &payer },
    )
    .map_err(refused)?;
    registry::check_passed_indexes(interface_index, implementation_index, &recipe)?;

    let implementation = recipe.implementation();
    let kind = implementation.recipe().map_err(|error| refused(error.into()))?;
    let named = implementation.steps().map_err(|error| refused(error.into()))?;
    require!(
        kind == RecipeKind::Flow && named.iter().all(|step| step.ready == NO_CONDITION),
        RegistryError::WrongWitness
    );

    let mut reader = Steps(steps);
    let mut remaining = built;
    let mut messages = Vec::new();

    for position in 0..named.len() {
        let step = reader.step()?;
        let position_byte = u8::try_from(position).map_err(|_| RegistryError::WrongWitness)?;
        let (slice, rest) =
            remaining.split_at_checked(usize::from(step.instructions)).ok_or(RegistryError::WrongWitness)?;
        remaining = rest;

        let fixed = accounts.get(usize::from(step.fixed)..).and_then(|rest| rest.first_chunk::<4>());
        let [interface_index, implementation_index, interface_version, implementation_version] =
            fixed.ok_or(RegistryError::WrongWitness)?;
        let chain_end = usize::from(step.chain_start).checked_add(usize::from(step.chain_len));
        let part = Part {
            intent: step.intent,
            outputs: step.outputs,
            bumps: step.bumps,
            builder_bumps: step.builder_bumps,
            fixed: [interface_index, implementation_index, interface_version, implementation_version],
            chain: chain_end
                .and_then(|end| accounts.get(usize::from(step.chain_start)..end))
                .ok_or(RegistryError::WrongWitness)?,
        };
        let tagged = StepIntent::read_tagged(step.intent).map_err(|_| RegistryError::WrongWitness)?;
        let step_intent =
            stated_step_intent(version::document(&implementation_data)?, flow.intent, position_byte, tagged)
                .map_err(|_| RegistryError::WrongWitness)?;
        let part = Part { intent: &step_intent, ..part };
        let step_of = StepOf { flow: *implementation, flow_intent: *recipe.intent(), step: position_byte };

        messages.push(part.check(slice, accounts, rent_payer, Some(&step_of), names)?);
    }

    require!(remaining.is_empty() && reader.0.is_empty(), RegistryError::WrongWitness);

    let chain = PassedAccounts::borrow(accounts)?;
    let values = Values { recipe: &recipe, chain: &chain, outputs: &[], intents: &[], stated_intent: None, names };
    let template = implementation.message().map_err(|error| refused(error.into()))?;
    let outcome = values.render(template, Column::Message).map_err(not_rendered)?;

    Ok(sdp_intents_render::flow_text(&outcome, &messages))
}

/// One step's header and arguments.
struct Step<'a> {
    fixed: u8,
    chain_start: u8,
    chain_len: u8,
    instructions: u8,
    intent: &'a [u8],
    outputs: &'a [u8],
    bumps: &'a [u8],
    builder_bumps: &'a [u8],
}

struct Steps<'a>(&'a [u8]);

impl<'a> Steps<'a> {
    fn step(&mut self) -> Result<Step<'a>> {
        let ([fixed, chain_start, chain_len, instructions], rest) =
            self.0.split_first_chunk::<4>().map(|(header, rest)| (*header, rest)).ok_or(RegistryError::WrongWitness)?;
        self.0 = rest;

        Ok(Step {
            fixed,
            chain_start,
            chain_len,
            instructions,
            intent: self.vec()?,
            outputs: self.vec()?,
            bumps: self.vec()?,
            builder_bumps: self.vec()?,
        })
    }

    fn vec(&mut self) -> Result<&'a [u8]> {
        let (len, rest) = self.0.split_first_chunk::<4>().ok_or(RegistryError::WrongWitness)?;
        let len = usize::try_from(u32::from_le_bytes(*len)).map_err(|_| RegistryError::WrongWitness)?;
        let (bytes, rest) = rest.split_at_checked(len).ok_or(RegistryError::WrongWitness)?;
        self.0 = rest;

        Ok(bytes)
    }
}
