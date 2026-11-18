//! The build of a stated intent whose recipe is a program, which the recipe's builder names as
//! `{builder.intent}`. A builder under CPI returns only a hash, so the planner simulates the stated
//! intent's builder at the top level, over its `MoreAccounts` rounds, and passes its result. The
//! recipe's builder checks it against the stated intent's builder (`programs/squads-builder`).
//!
//! The build is the instruction section with the rent payer as the placeholder, the builder's bumps,
//! and the accounts of its last round, each behind a `u32` count, all as a borsh `Vec<u8>`. A static
//! recipe's build is empty, because the recipe's builder builds it.

use sdp_intents_engine::{Chain, Payers, Recipe, Resolution};
use sdp_intents_spec::builder::StagedResult;
use sdp_intents_spec::{Address, RecipeKind, REGISTRY_PROGRAM, VERSION_HEADER_LEN};

use crate::segment::{Earlier, MAX_BUILDER_SIMULATIONS};
use crate::{PlanError, Simulation, SimulationResult};

pub(crate) enum StatedBuildStep {
    Fetch(Vec<Address>),
    Simulate(Simulation),
    /// The build as a borsh `Vec<u8>`.
    Built(Vec<u8>),
}

pub(crate) struct StatedBuildPlanner {
    intent: Vec<u8>,
    versions: [Address; 2],
    documents: Option<[Vec<u8>; 2]>,
    extra_accounts: Vec<Address>,
    builder_simulations: usize,
    awaiting: Option<Address>,
}

impl StatedBuildPlanner {
    /// `None` when the recipe states no intent.
    pub(crate) fn new(recipe: &Recipe<'_>) -> Result<Option<Self>, PlanError> {
        Ok(recipe.stated_intent()?.map(|stated| Self {
            intent: stated.document.to_vec(),
            versions: [stated.versions.interface, stated.versions.implementation],
            documents: None,
            extra_accounts: Vec::new(),
            builder_simulations: 0,
            awaiting: None,
        }))
    }

    pub(crate) fn next<C: Chain>(
        &mut self,
        earlier: &Earlier<'_, C>,
        funder: Address,
        scratch: Address,
    ) -> Result<StatedBuildStep, PlanError> {
        if self.awaiting.is_some() {
            return Err(PlanError::OutOfOrder);
        }

        if self.documents.is_none() {
            let missing: Vec<Address> =
                self.versions.iter().filter(|address| earlier.chain.account(address).is_none()).copied().collect();

            if !missing.is_empty() {
                return Ok(StatedBuildStep::Fetch(missing));
            }

            self.documents = Some(self.documents_in(earlier.chain)?);
        }

        let Some([interface, implementation]) = self.documents.as_ref() else { return Err(PlanError::OutOfOrder) };

        let nobody = Address::default();
        let mut recipe =
            Recipe::parse_published(interface, implementation, &self.intent, Payers { fee: &nobody, rent: &nobody })?;

        match recipe.implementation().recipe()? {
            RecipeKind::Static => return Ok(StatedBuildStep::Built(vec![0; 4])),
            RecipeKind::Program => {}
            _ => return Err(PlanError::StatedRecipe),
        }

        if let Resolution::Missing(missing) = recipe.resolve(earlier.chain)? {
            return Ok(StatedBuildStep::Fetch(missing.addresses().copied().collect()));
        }

        if self.builder_simulations == MAX_BUILDER_SIMULATIONS {
            return Err(PlanError::TooManyRounds);
        }

        let call = recipe.builder_call(earlier.chain, &self.extra_accounts)?;
        let simulation = Simulation {
            state: earlier.state.to_vec(),
            ..Simulation::staged(&call, earlier.instructions, funder, scratch)?
        };
        self.builder_simulations = self.builder_simulations.saturating_add(1);
        self.awaiting = Some(*call.program);

        Ok(StatedBuildStep::Simulate(simulation))
    }

    /// Takes the builder's result. `next` then returns the build, or the simulation of another round.
    pub(crate) fn simulated(&mut self, result: SimulationResult) -> Result<Option<Vec<u8>>, PlanError> {
        let builder = self.awaiting.take().ok_or(PlanError::OutOfOrder)?;

        if let Some(error) = result.error {
            return Err(PlanError::Simulation { error, logs: result.logs });
        }

        let return_data =
            result.return_data.filter(|data| data.program == builder).ok_or(PlanError::NoBuilderResult)?;
        let scratch = result.accounts.into_iter().next().flatten().ok_or(PlanError::NoScratch)?;

        match StagedResult::parse(&return_data.data, &scratch.data)? {
            StagedResult::Ready(ready) if ready.signers()?.is_empty() => {
                let extra: Vec<u8> = self.extra_accounts.iter().flat_map(|address| address.0).collect();
                let build = [listed(ready.instruction_section()?, 1)?, listed(ready.bumps()?, 1)?, listed(&extra, 32)?];

                Ok(Some(listed(&build.concat(), 1)?))
            }
            StagedResult::Ready(_) => Err(PlanError::StatedRecipe),
            StagedResult::MoreAccounts(addresses) => {
                self.extra_accounts.extend_from_slice(addresses);

                Ok(None)
            }
            StagedResult::Refused(refused) => {
                let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();

                Err(PlanError::Refused { code: text(refused.code), message: text(refused.message) })
            }
        }
    }

    /// Copies both documents out of the registry's version accounts.
    fn documents_in<C: Chain>(&self, chain: &C) -> Result<[Vec<u8>; 2], PlanError> {
        let document = |address: &Address| {
            let account = chain.account(address).ok_or(PlanError::Unresolved)?;
            let document = account.data.get(VERSION_HEADER_LEN..).filter(|_| *account.owner == REGISTRY_PROGRAM);

            document.map(<[u8]>::to_vec).ok_or(PlanError::NotAVersion(*address))
        };
        let [interface, implementation] = &self.versions;

        Ok([document(interface)?, document(implementation)?])
    }
}

/// `bytes`, which hold items of `item_len`, behind a `u32` count of items.
fn listed(bytes: &[u8], item_len: usize) -> Result<Vec<u8>, PlanError> {
    let count = bytes.len().checked_div(item_len).and_then(|count| u32::try_from(count).ok());
    let count =
        count.ok_or(PlanError::DoesNotFit { limit: crate::Limit::Bytes, used: bytes.len(), max: u32::MAX as usize })?;

    Ok([&count.to_le_bytes()[..], bytes].concat())
}
