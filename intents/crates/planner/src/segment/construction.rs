use sha2::{Digest as _, Sha256};

use sdp_intents_engine::{Chain, Payers, Recipe, Resolution};
use sdp_intents_spec::{Address, RecipeKind};

use crate::plan::{builder_program, Built};
use crate::remote::{self, RemoteAnswer, RemoteBody};
use crate::shielded::{self};
use crate::simulation::{BuilderAnswer, BuilderResult};
use crate::stated_build::{StatedBuildPlanner, StatedBuildStep};
use crate::{Digests, IntentDocuments, PlanError, Simulation, SimulationResult};

use super::{Earlier, SegmentPlace, SegmentPlanner, SegmentStep, State, MAX_BUILDER_SIMULATIONS};
impl<'a> SegmentPlanner<'a> {
    pub(crate) fn new(
        documents: IntentDocuments<'a>,
        payers: Payers<'a>,
        priority_fee_lamports: u64,
        place: SegmentPlace,
    ) -> Result<Self, PlanError> {
        let recipe = Recipe::parse(documents.interface, documents.implementation, documents.intent, payers)?;

        if recipe.interface().is_read() {
            return Err(PlanError::ReadInterface);
        }

        let digests = Digests {
            interface: Sha256::digest(documents.interface).into(),
            implementation: Sha256::digest(documents.implementation).into(),
        };

        let funder = *payers.fee;

        Ok(Self {
            recipe,
            intent: documents.intent,
            witnesses: documents.witnesses,
            stated_steps: documents.stated_steps,
            digests,
            priority_fee_lamports,
            memory_id: place.memory_id,
            funder,
            written_later: Vec::new(),
            expires_at: 0,
            flow: Vec::new(),
            scratch: place.scratch,
            labels: place.labels,
            extra_accounts: Vec::new(),
            builder_simulations: 0,
            stated_build: None,
            state: State::Resolving,
        })
    }

    pub(crate) fn next<C: Chain>(&mut self, earlier: &Earlier<'_, C>) -> Result<SegmentStep, PlanError> {
        match core::mem::replace(&mut self.state, State::Finished) {
            State::Resolving => self.resolve(earlier),
            State::Stating(stating) => self.plan_stated_build(*stating, earlier),
            State::Building => self.simulate_builder(earlier),
            State::Built(built) => self.simulate_segment(*built, earlier),
            State::Witnessing(witnessing) => self.plan_witness(*witnessing, earlier),
            State::Planned(segment) => Ok(SegmentStep::Planned(segment)),
            awaiting @ (State::AwaitingBuilder { .. }
            | State::AwaitingChecks(_)
            | State::AwaitingRemote
            | State::AwaitingSpend(_)) => {
                self.state = awaiting;
                Err(PlanError::OutOfOrder)
            }
            State::Finished => Err(PlanError::OutOfOrder),
        }
    }

    pub(crate) fn simulated(&mut self, result: SimulationResult) -> Result<(), PlanError> {
        match core::mem::replace(&mut self.state, State::Finished) {
            State::AwaitingBuilder { builder } => self.builder_result(builder, result),
            State::AwaitingChecks(checking) => self.checked(*checking, result),
            State::Stating(mut stating) => {
                stating.simulated(result)?;
                self.state = State::Stating(stating);

                Ok(())
            }
            State::Witnessing(mut witnessing) => {
                witnessing.current.simulated(result)?;
                self.state = State::Witnessing(witnessing);
                Ok(())
            }
            other @ (State::Resolving
            | State::Building
            | State::AwaitingRemote
            | State::AwaitingSpend(_)
            | State::Built(_)
            | State::Planned(_)
            | State::Finished) => {
                self.state = other;
                Err(PlanError::OutOfOrder)
            }
        }
    }

    pub(crate) fn called(&mut self, answer: RemoteAnswer) -> Result<(), PlanError> {
        match core::mem::replace(&mut self.state, State::Finished) {
            State::AwaitingRemote => {
                let RemoteAnswer { body, outputs } = answer;
                let built = match (self.recipe.implementation().recipe()?, body) {
                    (RecipeKind::RemoteTransaction, RemoteBody::Transaction(frozen)) => {
                        Built::from_frozen(&self.recipe, frozen, &outputs, self.priority_fee_lamports)?
                    }
                    (RecipeKind::Remote, RemoteBody::Instructions(instructions)) => {
                        Built::from_remote(&self.recipe, instructions, &outputs)?
                    }
                    (RecipeKind::Remote, RemoteBody::Transaction(_))
                    | (RecipeKind::RemoteTransaction, RemoteBody::Instructions(_)) => {
                        return Err(PlanError::RemoteAnswerKind)
                    }
                    (
                        RecipeKind::Static
                        | RecipeKind::Program
                        | RecipeKind::Shielded
                        | RecipeKind::Flow
                        | RecipeKind::Read
                        | RecipeKind::RemoteOutputs,
                        _,
                    ) => return Err(PlanError::OutOfOrder),
                };

                self.state = State::Built(Box::new(built));
                Ok(())
            }
            State::AwaitingSpend(spend) => {
                self.state = State::Built(Box::new(shielded::built(&self.recipe, &spend, answer)?));
                Ok(())
            }
            other @ (State::Resolving
            | State::Stating(_)
            | State::Building
            | State::AwaitingBuilder { .. }
            | State::Built(_)
            | State::Witnessing(_)
            | State::AwaitingChecks(_)
            | State::Planned(_)
            | State::Finished) => {
                self.state = other;
                Err(PlanError::OutOfOrder)
            }
        }
    }

    /// A remote segment's guarantees hold only when Lighthouse asserts them, unless the intent turns
    /// every onchain check off and trusts the endpoint.
    pub(super) fn call_remote(&mut self) -> Result<SegmentStep, PlanError> {
        let options = self.recipe.intent().options()?;

        let remote_instructions = self.recipe.implementation().recipe()? == RecipeKind::Remote;

        if remote_instructions && options.verify_intent && !options.assertions {
            return Err(PlanError::RemoteNeedsAssertions);
        }

        self.state = State::AwaitingRemote;

        Ok(SegmentStep::Call(remote::call(&self.recipe, self.priority_fee_lamports)?))
    }

    /// A shielded spend is built by the caller, which holds the spender's keys. `verify_intent` cannot
    /// rebuild it, so its guarantees hold onchain only when Lighthouse asserts them, as for a remote
    /// recipe.
    pub(super) fn call_shielded<C: Chain>(&mut self, earlier: &Earlier<'_, C>) -> Result<SegmentStep, PlanError> {
        let options = self.recipe.intent().options()?;

        if options.verify_intent && !options.assertions {
            return Err(PlanError::RemoteNeedsAssertions);
        }

        let circuit = shielded::circuit_address(&self.recipe)?;

        if earlier.chain.account(&circuit).is_none() {
            self.state = State::Resolving;

            return Ok(SegmentStep::Fetch(vec![circuit]));
        }

        let call = shielded::call(&self.recipe, earlier.chain, self.priority_fee_lamports)?;
        self.state = State::AwaitingSpend(Box::new(call.spend.clone()));

        Ok(SegmentStep::Shield(call))
    }

    /// A fetch that the recipe needs also asks for every account that the segment names and that
    /// the recipe already resolved, so that a static recipe's accounts arrive in one call.
    pub(super) fn resolve<C: Chain>(&mut self, earlier: &Earlier<'_, C>) -> Result<SegmentStep, PlanError> {
        if let Resolution::Missing(missing) = self.recipe.resolve(earlier.chain)? {
            let needed: Vec<Address> = missing.addresses().copied().collect();
            let known = self.known_accounts()?;
            let addresses = needed.into_iter().chain(known).fold(Vec::new(), |mut addresses, address| {
                if earlier.chain.account(&address).is_none() && !addresses.contains(&address) {
                    addresses.push(address);
                }

                addresses
            });
            self.state = State::Resolving;

            return Ok(SegmentStep::Fetch(addresses));
        }

        match self.recipe.implementation().recipe()? {
            RecipeKind::Static => self.simulate_segment(Built::from_static(&self.recipe, earlier.chain)?, earlier),
            RecipeKind::Program => match StatedBuildPlanner::new(&self.recipe, self.stated_steps)? {
                Some(stating) if self.stated_build.is_none() => self.plan_stated_build(stating, earlier),
                _ => self.simulate_builder(earlier),
            },
            RecipeKind::Remote | RecipeKind::RemoteTransaction => self.call_remote(),
            RecipeKind::Shielded => self.call_shielded(earlier),
            RecipeKind::Flow => Err(PlanError::FlowRecipe),
            RecipeKind::Read | RecipeKind::RemoteOutputs => Err(PlanError::ReadInterface),
        }
    }

    pub(super) fn simulate_builder<C: Chain>(&mut self, earlier: &Earlier<'_, C>) -> Result<SegmentStep, PlanError> {
        if self.builder_simulations == MAX_BUILDER_SIMULATIONS {
            return Err(PlanError::TooManyRounds);
        }

        let stated_build = self.stated_build.as_deref().unwrap_or_default();
        let call = self.recipe.stated_builder_call(earlier.chain, &self.extra_accounts, stated_build)?;
        let builder = *call.program;
        let simulation = Simulation {
            state: earlier.state.to_vec(),
            ..Simulation::staged(&call, earlier.instructions, self.funder, self.scratch)?
        };

        self.builder_simulations = self.builder_simulations.saturating_add(1);
        self.state = State::AwaitingBuilder { builder };

        Ok(SegmentStep::Simulate(simulation))
    }

    pub(super) fn plan_stated_build<C: Chain>(
        &mut self,
        mut stating: StatedBuildPlanner,
        earlier: &Earlier<'_, C>,
    ) -> Result<SegmentStep, PlanError> {
        let step = match stating.next(earlier, self.funder, self.scratch)? {
            StatedBuildStep::Fetch(addresses) => SegmentStep::Fetch(addresses),
            StatedBuildStep::Simulate(simulation) => SegmentStep::Simulate(simulation),
            StatedBuildStep::Built(build) => {
                self.stated_build = Some(build);

                return self.simulate_builder(earlier);
            }
        };

        self.state = State::Stating(Box::new(stating));

        Ok(step)
    }

    pub(super) fn builder_result(&mut self, builder: Address, result: SimulationResult) -> Result<(), PlanError> {
        match staged(&self.recipe, builder, result)? {
            Staged::Ready(built) => self.state = State::Built(built),
            Staged::MoreAccounts(addresses) => {
                self.extra_accounts.extend(addresses);
                self.state = State::Building;
            }
        }

        Ok(())
    }

    /// The builder program of a program recipe.
    pub(super) fn builder(&self) -> Option<Address> {
        builder_program(&self.recipe)
    }
}
pub(crate) enum Staged {
    Ready(Box<Built>),
    MoreAccounts(Vec<Address>),
}

/// Reads the result that `builder` wrote to scratch in a staged simulation. A refusal is an error.
pub(crate) fn staged(recipe: &Recipe<'_>, builder: Address, result: SimulationResult) -> Result<Staged, PlanError> {
    match BuilderAnswer::read(builder, result)?.result()? {
        BuilderResult::Ready(ready) => Ok(Staged::Ready(Box::new(Built::from_ready(recipe, &ready)?))),
        BuilderResult::MoreAccounts(addresses) => Ok(Staged::MoreAccounts(addresses.to_vec())),
    }
}
