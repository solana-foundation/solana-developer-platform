//! A stated intent input: an intent that the signer gives, such as a proposal's transaction. Its
//! implementation must be approved, and its message is its implementation's message with the
//! outputs of its build. A stated flow's message holds each step's, and each step's implementation
//! must be approved too.
//!
//! The registry checks the build that the planner passes as `{builder.intent}` ([`stated_build`]),
//! and renders from it. The interface index and the implementation index of the stated intent,
//! then of each step, end the instruction's accounts.
//!
//! [`stated_build`]: crate::verify::stated_build

use alloc::string::String;
use alloc::vec::Vec;

use anchor_lang::prelude::*;
use pinocchio::account::Ref;
use sdp_intents_engine::{Payers, Recipe};
use sdp_intents_render::{stated_step_intent, Name, StatedIntent};
use sdp_intents_spec::builder::{StatedBuild, StatedSteps};
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::{Address as SpecAddress, Intent, RecipeKind};

use crate::error::RegistryError;
use crate::state::version;
use crate::verify::chain::PassedAccounts;
use crate::verify::check::not_rendered;
use crate::verify::stated_build::StatedBuilds;
use crate::verify::{refused, registry};

/// What `verify_intent` passes for the stated intent.
pub struct Stated<'a> {
    /// The accounts before the nested intents' accounts, which hold the version accounts.
    pub own: &'a [AccountView],
    /// Two indexes for each stated intent, the steps of a stated flow included.
    pub indexes: &'a [AccountView],
    /// The build as a borsh `Vec<u8>`.
    pub build: &'a [u8],
}

/// The data of one stated intent's version accounts, borrowed in place.
struct Loaded<'a> {
    interface: Ref<'a, [u8]>,
    implementation: Ref<'a, [u8]>,
}

impl Stated<'_> {
    /// The stated intent's message, once each implementation is approved for its interface and each
    /// build is checked. A stated intent cannot opt out of approval.
    pub fn check(&self, recipe: &Recipe<'_>, names: &[Name]) -> Result<Option<String>> {
        let stated = recipe.stated_intent().map_err(refused)?;
        let Some(stated) = stated else {
            require!(self.indexes.is_empty(), RegistryError::WrongWitness);

            return Ok(None);
        };

        let chain = PassedAccounts::borrow(self.own)?;
        let payer = recipe.stated_payer().map_err(refused)?;
        let builds = StatedBuilds {
            chain: &chain,
            payer: payer.map(|payer| chain.view(payer).ok_or(RegistryError::NoStatedPayer)).transpose()?,
        };
        let own = self.load(&chain, stated.document)?;
        let flow = self.approved(&own, stated.document, 0)? == RecipeKind::Flow;
        let build = self.build.get(4..).ok_or(RegistryError::WrongWitness)?;

        if !flow {
            require!(self.indexes.len() == 2, RegistryError::WrongWitness);
            let build = StatedBuild::read(build).map_err(refused_spec)?;
            builds.check([own.document(0)?, own.document(1)?], stated.document, &build)?;
            let stated = StatedIntent {
                interface: own.document(0)?,
                implementation: own.document(1)?,
                intent: stated.document,
                outputs: build.outputs,
            };

            return sdp_intents_render::stated_intent_message(&stated, &chain, names).map(Some).map_err(not_rendered);
        }

        let steps = StatedSteps::read(build)
            .map_err(refused_spec)?
            .collect::<core::result::Result<Vec<_>, _>>()
            .map_err(refused_spec)?;
        let expected = steps.len().checked_add(1).and_then(|intents| intents.checked_mul(2));
        require!(expected == Some(self.indexes.len()), RegistryError::WrongWitness);

        let flow_implementation = own.document(1)?;
        let step_intents = steps
            .iter()
            .zip(0u8..)
            .map(|(step, position)| stated_step_intent(flow_implementation, stated.document, position, step.intent))
            .collect::<core::result::Result<Vec<_>, _>>()
            .map_err(not_rendered)?;
        let loaded = step_intents.iter().map(|intent| self.load(&chain, intent)).collect::<Result<Vec<_>>>()?;
        step_intents
            .iter()
            .zip(&loaded)
            .zip(1usize..)
            .try_for_each(|((intent, documents), position)| self.approved(documents, intent, position).map(drop))?;
        steps.iter().zip(&step_intents).zip(&loaded).try_for_each(|((step, intent), documents)| {
            builds.check([documents.document(0)?, documents.document(1)?], intent, &step.build)
        })?;

        let flow = StatedIntent {
            interface: own.document(0)?,
            implementation: own.document(1)?,
            intent: stated.document,
            outputs: &[],
        };
        let steps = steps
            .iter()
            .zip(&step_intents)
            .zip(&loaded)
            .map(|((step, intent), documents)| {
                Ok(StatedIntent {
                    interface: documents.document(0)?,
                    implementation: documents.document(1)?,
                    intent,
                    outputs: step.build.outputs,
                })
            })
            .collect::<Result<Vec<_>>>()?;

        sdp_intents_render::stated_flow_message(&flow, &steps, &chain, names).map(Some).map_err(not_rendered)
    }

    /// Both documents that `intent` names, from the version accounts among the passed accounts.
    fn load<'v>(&self, chain: &PassedAccounts<'v>, intent: &[u8]) -> Result<Loaded<'v>> {
        let parsed = Intent::parse(intent).map_err(|_| RegistryError::WrongWitness)?;
        let view = |kind: DocumentKind, id| {
            let address = sdp_intents_engine::version_address(kind, id).ok_or(RegistryError::WrongWitness)?;

            chain.view(&address).ok_or(RegistryError::WrongWitness)
        };
        let interface = version::load(view(DocumentKind::Interface, parsed.interface())?, DocumentKind::Interface)?;
        let implementation =
            version::load(view(DocumentKind::Implementation, parsed.implementation())?, DocumentKind::Implementation)?;

        Ok(Loaded { interface, implementation })
    }

    /// The intent's recipe kind, once its implementation is approved by the indexes at `position`.
    fn approved(&self, documents: &Loaded<'_>, intent: &[u8], position: usize) -> Result<RecipeKind> {
        let nobody = SpecAddress::default();
        let payers = Payers { fee: &nobody, rent: &nobody };
        let recipe =
            Recipe::parse_published(documents.document(0)?, documents.document(1)?, intent, payers).map_err(refused)?;
        let options = recipe.intent().options().map_err(|error| refused(error.into()))?;
        require!(!options.allow_unapproved, RegistryError::NotApproved);

        let first = position.checked_mul(2).ok_or(RegistryError::WrongWitness)?;
        let [interface_index, implementation_index] =
            self.indexes.get(first..).and_then(|rest| rest.first_chunk::<2>()).ok_or(RegistryError::WrongWitness)?;
        registry::check_passed_indexes(interface_index, implementation_index, &recipe)?;

        recipe.implementation().recipe().map_err(refused_spec)
    }
}

impl Loaded<'_> {
    /// The interface's document at 0, and the implementation's at 1.
    fn document(&self, which: usize) -> Result<&[u8]> {
        let data = if which == 0 { &self.interface } else { &self.implementation };

        version::document(data)
    }
}

fn refused_spec(error: sdp_intents_spec::SpecError) -> Error {
    refused(error.into())
}
