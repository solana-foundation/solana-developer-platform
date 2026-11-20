//! The check of a stated intent's build (`sdp_intents_spec::builder::StatedBuild`). The planner
//! builds the stated intent at the top level and passes the result as `{builder.intent}`. The
//! recipe's builder uses that build as it is, and the registry checks it here.
//!
//! A static recipe's build must hold the outputs that the engine binds. A program recipe's builder
//! runs again by CPI, with the stated payer as the rent payer. Its hash must equal the SHA-256 of the
//! build's section with each reference expanded, and its outputs must equal the build's. The
//! registry calls the builder, not the recipe's builder, so a builder of the registry can build a
//! stated intent: the runtime refuses a call back into the registry from another program.

use alloc::vec::Vec;

use anchor_lang::prelude::*;
use sdp_intents_builder::stated::expand_section;
use sdp_intents_engine::{Payers, Recipe, Resolution};
use sdp_intents_spec::builder::StatedBuild;
use sdp_intents_spec::RecipeKind;

use crate::error::RegistryError;
use crate::state::spec_address;
use crate::verify::chain::PassedAccounts;
use crate::verify::{program_recipe, refused, static_recipe};

/// What every build of one stated intent shares: the passed accounts and the stated payer.
pub(crate) struct StatedBuilds<'v, 'a> {
    pub chain: &'v PassedAccounts<'a>,
    /// The account that the outer implementation names to pay for the stated intent, if any.
    pub payer: Option<&'a AccountView>,
}

impl StatedBuilds<'_, '_> {
    /// `documents` are the interface and the implementation that `intent` names.
    pub fn check(&self, documents: [&[u8]; 2], intent: &[u8], build: &StatedBuild<'_>) -> Result<()> {
        let [interface, implementation] = documents;
        let kind = sdp_intents_spec::Implementation::parse_published(implementation)
            .and_then(|implementation| implementation.recipe())
            .map_err(|error| refused(error.into()))?;

        match kind {
            RecipeKind::Static => {
                let payer = self.payer.map(|view| spec_address(view.address())).unwrap_or_default();
                let mut recipe =
                    Recipe::parse_published(interface, implementation, intent, Payers { fee: &payer, rent: &payer })
                        .map_err(refused)?;
                resolve(&mut recipe, self.chain)?;
                let only_outputs =
                    build.section.is_empty() && build.bumps.is_empty() && build.extra_accounts.is_empty();

                require!(
                    only_outputs && static_recipe::outputs(&recipe)? == build.outputs,
                    RegistryError::WrongStatedBuild
                );

                Ok(())
            }
            RecipeKind::Program => self.check_program(documents, intent, build),
            RecipeKind::Remote
            | RecipeKind::RemoteTransaction
            | RecipeKind::Shielded
            | RecipeKind::Flow
            | RecipeKind::Read
            | RecipeKind::RemoteOutputs => Err(RegistryError::WrongRecipeKind.into()),
        }
    }

    fn check_program(
        &self,
        [interface, implementation]: [&[u8]; 2],
        intent: &[u8],
        build: &StatedBuild<'_>,
    ) -> Result<()> {
        let payer_view = self.payer.ok_or(RegistryError::NoStatedPayer)?;
        let payer = spec_address(payer_view.address());
        let mut recipe =
            Recipe::parse_published(interface, implementation, intent, Payers { fee: &payer, rent: &payer })
                .map_err(refused)?;
        resolve(&mut recipe, self.chain)?;
        recipe.state_builder_bumps(build.bumps).map_err(refused)?;

        let extra_accounts: Vec<sdp_intents_spec::Address> =
            build.extra_accounts.iter().map(|address| sdp_intents_spec::Address(*address)).collect();
        let hashed = program_recipe::call_with(&recipe, self.chain, &extra_accounts, payer_view, &[])?;

        let call = recipe.builder_call(self.chain, &extra_accounts).map_err(refused)?;
        let called = call.accounts().map(|account| account.map(|account| *account.address));
        let called = called.collect::<core::result::Result<Vec<_>, _>>().map_err(refused)?;
        let addresses = recipe.implementation().addresses().map_err(|error| refused(error.into()))?;
        let references: Vec<sdp_intents_spec::Address> =
            called.into_iter().chain([payer]).chain(addresses.iter().copied()).collect();
        let section = expand_section(build.section, &references).map_err(|_| RegistryError::WrongStatedBuild)?;

        let matches = hashed.signers.is_empty()
            && hashed.outputs == build.outputs
            && hashed.instructions_hash == anchor_lang::sha256(&section);
        require!(matches, RegistryError::WrongStatedBuild);

        Ok(())
    }
}

/// The stated intent's accounts hold no fixed place among the passed accounts, so only the data that
/// its recipe reads must be there.
fn resolve(recipe: &mut Recipe<'_>, chain: &PassedAccounts<'_>) -> Result<()> {
    match recipe.resolve(chain).map_err(refused)? {
        Resolution::Complete => Ok(()),
        Resolution::Missing(_) => Err(RegistryError::WrongStatedBuild.into()),
    }
}
