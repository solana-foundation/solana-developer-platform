//! Plans one intent's segment of the transaction. Each simulation runs the earlier segments first,
//! so a builder, the rendered values, and the checks read the state after them.
//!
//! A segment takes one simulation of the whole segment: `verify_intent`, the Lighthouse instructions
//! (`onchain.rs`), and the built instructions. Its onchain checks hold a placeholder rent cap,
//! because only the simulation shows the rent. The planner checks the postconditions and the payer
//! rules against it, then builds the onchain checks again with the rent that it measured. The
//! landed transaction differs from the simulated one only in that number, and a smaller cap that
//! the rent fits passes the same way.

use sha2::{Digest as _, Sha256};

use sdp_intents_engine::{Chain, NoAccounts, Payers, Recipe, Resolution};
use sdp_intents_spec::{Address, RecipeKind};

use crate::labels::{book_names, planned_labels, PlannedLabels};
use crate::onchain::{OnchainChecks, OnchainInputs, PLACEHOLDER_RENT_CAP};
use crate::plan::{builder_program, message_part, signatures, Built, PlannedIntent};
use crate::remote::{self, RemoteAnswer, RemoteBody, RemoteCall};
use crate::shielded::{self, ShieldedCall, ShieldedSpend};
use crate::simulation::{BuilderAnswer, BuilderResult};
use crate::stated::{stated_message, StatedMessage};
use crate::stated_build::{StatedBuildPlanner, StatedBuildStep};
use crate::verify::{Snapshot, Verification};
use crate::witness::{WitnessPlanner, WitnessStep};
use crate::{
    Account, Digests, FixedMessage, FrozenTransaction, Instruction, IntentDocuments, PlanError, RequiredSignature,
    Simulation, SimulationResult, Transaction, Witness,
};
use sdp_intents_render::{intent_outputs, Column, MessagePart, Name, Values};

/// A builder asks for accounts in at most 4 rounds.
pub(crate) const MAX_BUILDER_SIMULATIONS: usize = 4;

/// The segments before this one: their instructions, the fee of their simulation, and the chain
/// after them.
pub(crate) struct Earlier<'e, C> {
    pub(crate) instructions: &'e [Instruction],
    pub(crate) fee: u64,
    pub(crate) chain: &'e C,
    /// What a spend that runs with the intents leaves, which every simulation starts from.
    pub(crate) state: &'e [(Address, Account)],
}

pub(crate) enum SegmentStep {
    Fetch(Vec<Address>),
    Simulate(Simulation),
    Call(RemoteCall),
    Shield(ShieldedCall),
    Planned(Box<Segment>),
}

/// A planned segment, and the simulation of the transaction up to its end.
pub(crate) struct Segment {
    pub(crate) intent: PlannedIntent,
    /// The intent's part of the plan message.
    pub(crate) message: MessagePart,
    pub(crate) onchain: OnchainChecks,
    pub(crate) built: Vec<Instruction>,
    pub(crate) frozen: Option<FrozenTransaction>,
    pub(crate) signatures: Vec<RequiredSignature>,
    /// The accounts that the segment can change, and their state after it, in the same order.
    pub(crate) observed: Vec<Address>,
    pub(crate) after: Vec<Option<Account>>,
    pub(crate) fee: u64,
    pub(crate) units_consumed: u64,
    /// The units of each top-level instruction of the simulation, which ran the transaction so far.
    pub(crate) units_by_instruction: Vec<Option<u64>>,
    pub(crate) loaded_accounts_data_size: Option<u32>,
}

/// Where a segment sits in the plan, and what it shares with the other segments.
#[derive(Clone, Copy)]
pub(crate) struct SegmentPlace {
    pub(crate) memory_id: u8,
    /// Any address that holds no account, where a builder simulation writes its result.
    pub(crate) scratch: Address,
    pub(crate) labels: Option<Address>,
}

pub(crate) struct SegmentPlanner<'a> {
    recipe: Recipe<'a>,
    intent: &'a [u8],
    witnesses: &'a [Witness<'a>],
    /// The step intents of a stated flow, in order.
    stated_steps: &'a [Vec<u8>],
    digests: Digests,
    priority_fee_lamports: u64,
    memory_id: u8,
    /// The account that pays a builder simulation's fee and scratch rent.
    pub(crate) funder: Address,
    /// The accounts that a later segment writes, which this one guards when it names them.
    pub(crate) written_later: Vec<Address>,
    /// The Unix time after which `verify_intent` refuses to run. The planner sets it before the
    /// segment plans.
    pub(crate) expires_at: u64,
    /// The flow context that `verify_intent` carries, or nothing when the plan is no flow step.
    pub(crate) flow: Vec<u8>,
    scratch: Address,
    /// The signer's book, whose labels the message prints.
    labels: Option<Address>,
    extra_accounts: Vec<Address>,
    builder_simulations: usize,
    /// The stated intent's build, which the builder names as `{builder.intent}`, once planned.
    stated_build: Option<Vec<u8>>,
    state: State<'a>,
}

enum State<'a> {
    Resolving,
    /// The planner builds the stated intent before the builder runs.
    Stating(Box<StatedBuildPlanner>),
    Building,
    /// A simulation of a call to `builder` has no answer yet.
    AwaitingBuilder {
        builder: Address,
    },
    /// The remote endpoint has no answer yet.
    AwaitingRemote,
    /// The caller has not built the spend of this statement yet.
    AwaitingSpend(Box<ShieldedSpend>),
    Built(Box<Built>),
    /// The segment is built, and the planner plans the witness of its next intent output.
    Witnessing(Box<Witnessing<'a>>),
    AwaitingChecks(Box<Checking>),
    Planned(Box<Segment>),
    Finished,
}

struct Witnessing<'a> {
    built: Built,
    current: WitnessPlanner<'a>,
}

/// The segment, simulated after the earlier segments, with what the plan needs once the simulation
/// passes.
struct Checking {
    built: Built,
    earlier_fee: u64,
    /// The fee of the transaction up to this segment, for a simulation that reports none.
    estimated_fee: u64,
    observe: Vec<Address>,
    before: Vec<Account>,
    guarantees: Vec<String>,
    message: MessagePart,
    /// The mints and the organization that the message names, and the signer's book when the
    /// message prints one of its labels.
    message_accounts: Vec<Address>,
    labels: Option<PlannedLabels>,
    display: String,
    signatures: Vec<RequiredSignature>,
}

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
    fn call_remote(&mut self) -> Result<SegmentStep, PlanError> {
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
    fn call_shielded<C: Chain>(&mut self, earlier: &Earlier<'_, C>) -> Result<SegmentStep, PlanError> {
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
    fn resolve<C: Chain>(&mut self, earlier: &Earlier<'_, C>) -> Result<SegmentStep, PlanError> {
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

    fn simulate_builder<C: Chain>(&mut self, earlier: &Earlier<'_, C>) -> Result<SegmentStep, PlanError> {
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

    fn plan_stated_build<C: Chain>(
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

    fn builder_result(&mut self, builder: Address, result: SimulationResult) -> Result<(), PlanError> {
        match staged(&self.recipe, builder, result)? {
            Staged::Ready(built) => self.state = State::Built(built),
            Staged::MoreAccounts(addresses) => {
                self.extra_accounts.extend(addresses);
                self.state = State::Building;
            }
        }

        Ok(())
    }

    /// Renders what needs account data, then simulates the segment after the earlier segments. The
    /// fee payer and the segment's writable accounts are snapshot first, because only they can
    /// change.
    fn simulate_segment<C: Chain>(&mut self, built: Built, earlier: &Earlier<'_, C>) -> Result<SegmentStep, PlanError> {
        if built.instructions.is_empty() {
            return Err(PlanError::NoInstructions);
        }

        // Every message of the segment, nested ones included, reads the signer's book.
        if let Some(book) = self.labels.filter(|book| earlier.chain.account(book).is_none()) {
            self.state = State::Built(Box::new(built));
            return Ok(SegmentStep::Fetch(vec![book]));
        }

        let expected = intent_outputs(&self.recipe, &built.outputs)?;
        let payers = self.recipe.payers();
        let signers: Vec<Address> =
            remote::signer_inputs(&self.recipe)?.into_iter().chain([*payers.fee, *payers.rent]).collect();
        let book = book_names(earlier.chain, self.labels.as_ref(), &signers)?;
        let names: Vec<Name> = book.iter().cloned().chain(self.names(earlier.chain)?).collect();

        if expected.len() != self.witnesses.len() {
            return Err(PlanError::WitnessCount { outputs: expected.len(), witnesses: self.witnesses.len() });
        }

        if let Some((witness, output)) = self.witnesses.iter().zip(&expected).nth(built.witnesses.len()) {
            let current = WitnessPlanner::new(witness, *output, names)?;

            return self.plan_witness(Witnessing { built, current }, earlier);
        }

        let stated_intent = match stated_message(&self.recipe, self.stated_build.as_deref(), earlier.chain, &names)? {
            StatedMessage::Missing(addresses) => {
                self.state = State::Built(Box::new(built));

                return Ok(SegmentStep::Fetch(addresses));
            }
            StatedMessage::Rendered(message) => message,
        };

        let fee_payer = *self.recipe.payers().fee;
        let segment = Transaction::unbudgeted(fee_payer, built.instructions.clone());
        let observe = segment.changeable_after(earlier.instructions, &self.written_later);
        let intents: Vec<String> = built.witnesses.iter().map(|witness| witness.message.clone()).collect();
        let values = Values {
            recipe: &self.recipe,
            chain: earlier.chain,
            outputs: &built.outputs,
            intents: &intents,
            stated_intent: stated_intent.as_deref(),
            names: &names,
            unbound: 0,
        };

        let message_accounts = values.message_accounts()?;
        let missing = observe.iter().chain(&message_accounts).fold(Vec::new(), |mut missing, address| {
            if earlier.chain.account(address).is_none() && !missing.contains(address) {
                missing.push(*address);
            }

            missing
        });

        if !missing.is_empty() {
            self.state = State::Built(Box::new(built));
            return Ok(SegmentStep::Fetch(missing));
        }

        let guarantees = values.guarantees()?;
        let message = message_part(&values)?;
        let display = values.render(self.recipe.interface().display()?, Column::Display)?;
        let signatures = signatures(&values, &segment, &built)?;
        let before: Vec<Account> = observe.iter().map(|address| snapshot_of(earlier.chain, address)).collect();
        let onchain = self.onchain_checks(&built, &observe, &before, PLACEHOLDER_RENT_CAP)?;

        let instructions = earlier
            .instructions
            .iter()
            .chain(&onchain.verify)
            .chain(&onchain.snapshots)
            .chain(&built.instructions)
            .chain(&onchain.checks);
        let transaction = match &built.frozen {
            Some(frozen) => frozen.transaction.clone(),
            None => self.transaction(instructions),
        };
        let fixed = built
            .frozen
            .as_ref()
            .map(|frozen| FixedMessage { bytes: frozen.message.clone(), lookup_tables: frozen.lookup_tables.clone() });
        transaction.check_fit()?;

        let labels = planned_labels(self.labels.as_ref(), &book, &message.text());
        let message_accounts = message_accounts.into_iter().chain(labels.as_ref().map(|labels| labels.book)).collect();
        let checking = Checking {
            estimated_fee: transaction.fee(),
            earlier_fee: earlier.fee,
            built,
            observe: observe.clone(),
            before,
            guarantees,
            message,
            message_accounts,
            labels,
            display,
            signatures,
        };
        self.state = State::AwaitingChecks(Box::new(checking));

        Ok(SegmentStep::Simulate(Simulation { transaction, observe, fixed, state: earlier.state.to_vec() }))
    }

    fn plan_witness<C: Chain>(
        &mut self,
        mut witnessing: Witnessing<'a>,
        earlier: &Earlier<'_, C>,
    ) -> Result<SegmentStep, PlanError> {
        let step = match witnessing.current.next(earlier, self.funder, self.scratch)? {
            WitnessStep::Fetch(addresses) => SegmentStep::Fetch(addresses),
            WitnessStep::Simulate(simulation) => SegmentStep::Simulate(simulation),
            WitnessStep::Planned(planned) => {
                witnessing.built.witnesses.push(planned);

                return self.simulate_segment(witnessing.built, earlier);
            }
        };
        self.state = State::Witnessing(Box::new(witnessing));

        Ok(step)
    }

    /// Checks the postconditions and the payer rules, then builds the onchain checks with the rent
    /// cap that the simulation measures.
    fn checked(&mut self, checking: Checking, result: SimulationResult) -> Result<(), PlanError> {
        let snapshots = snapshots(&checking, &result)?;
        let fee = result.fee.unwrap_or(checking.estimated_fee);
        let verification = Verification::new(
            &self.recipe,
            &checking.built.outputs,
            &snapshots,
            &checking.built.instructions,
            fee.saturating_sub(checking.earlier_fee),
        )?;

        verification.check(&checking.guarantees)?;
        check_provider_signers(&self.recipe, &checking.built, &snapshots)?;

        let rent_cap = verification.rent_cap();
        let message = checking.message.clone().with_rent_cap(rent_cap);
        let onchain = self.onchain_checks(&checking.built, &checking.observe, &checking.before, rent_cap)?;

        self.state = State::Planned(Box::new(self.segment(checking, onchain, message, result)?));

        Ok(())
    }

    fn onchain_checks(
        &self,
        built: &Built,
        observed: &[Address],
        before: &[Account],
        rent_cap: u64,
    ) -> Result<OnchainChecks, PlanError> {
        let options = self.recipe.intent().options()?;

        if !options.verify_intent && !options.assertions {
            return Ok(OnchainChecks::default());
        }

        let inputs = OnchainInputs {
            recipe: &self.recipe,
            intent: self.intent,
            built,
            extra_accounts: &self.extra_accounts,
            observed,
            before,
            rent_cap,
            expires_at: self.expires_at,
            flow: &self.flow,
            memory_id: self.memory_id,
            stated_build: self.stated_build.as_deref(),
            stated_steps: self.stated_steps,
            written_later: &self.written_later,
        };

        inputs.checks()
    }

    fn segment(
        &self,
        checking: Checking,
        onchain: OnchainChecks,
        message: MessagePart,
        result: SimulationResult,
    ) -> Result<Segment, PlanError> {
        Ok(Segment {
            message,
            intent: PlannedIntent {
                intent: self.intent.to_vec(),
                text: checking.message.text(),
                message_accounts: checking.message_accounts,
                display: checking.display,
                digests: self.digests,
                builder: self.builder(),
                outputs: checking.built.outputs,
                builder_simulations: self.builder_simulations,
                verify: None,
                span: 0..0,
                labels: checking.labels,
            },
            onchain,
            frozen: checking.built.frozen,
            built: checking.built.instructions,
            signatures: checking.signatures,
            observed: checking.observe,
            after: result.accounts,
            fee: result.fee.unwrap_or(checking.estimated_fee),
            units_consumed: result.units_consumed.ok_or(PlanError::NoUnits)?,
            units_by_instruction: crate::simulation::units_by_instruction(&result.logs),
            loaded_accounts_data_size: result.loaded_accounts_data_size,
        })
    }

    fn transaction<'i>(&self, instructions: impl Iterator<Item = &'i Instruction>) -> Transaction {
        Transaction {
            priority_fee_lamports: self.priority_fee_lamports,
            ..Transaction::unbudgeted(*self.recipe.payers().fee, instructions.cloned().collect())
        }
    }

    /// The payers, each account of the implementation that resolved, the mints and organizations that the
    /// message reads, the segment's Lighthouse memory, and the clock, which every simulation reads.
    fn known_accounts(&self) -> Result<Vec<Address>, PlanError> {
        let payers = self.recipe.payers();
        let resolved = self.recipe.resolved_addresses().copied();
        let values = Values::new(&self.recipe, &NoAccounts);
        let memory = sdp_intents_lighthouse::Memory::find(payers.fee, self.memory_id).map(|memory| memory.address);

        Ok([*payers.fee, *payers.rent]
            .into_iter()
            .chain(resolved)
            .chain(values.input_mints()?)
            .chain(values.publishers())
            .chain(memory)
            .chain([crate::programs::CLOCK_SYSVAR])
            .chain(self.labels)
            .collect())
    }

    /// The genesis hash of the implementation's cluster.
    pub(crate) fn cluster(&self) -> &Address {
        self.recipe.implementation().cluster()
    }

    /// The implementation's names (`sdp_intents_render::Name`). They apply to the segment's message
    /// and to each nested message.
    fn names<C: Chain>(&self, chain: &C) -> Result<Vec<Name>, PlanError> {
        let values = Values::new(&self.recipe, chain);

        Ok(values.own_names()?)
    }

    /// The caller or an endpoint answers this recipe while it plans.
    pub(crate) fn is_answered(&self) -> Result<bool, PlanError> {
        Ok(matches!(
            self.recipe.implementation().recipe()?,
            RecipeKind::Remote | RecipeKind::RemoteTransaction | RecipeKind::Shielded
        ))
    }

    pub(crate) fn is_shielded(&self) -> Result<bool, PlanError> {
        Ok(self.recipe.implementation().recipe()? == RecipeKind::Shielded)
    }

    /// The builder program of a program recipe.
    fn builder(&self) -> Option<Address> {
        builder_program(&self.recipe)
    }
}

/// A builder simulation's result: the built instructions, or the accounts of another round.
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

fn snapshot_of<C: Chain>(chain: &C, address: &Address) -> Account {
    chain.account(address).map(Account::from).unwrap_or_default()
}

/// Each observed account before the simulation and after it.
/// Each account that a provider signed for is one that the implementation lists, or one that the
/// transaction creates, which holds nothing before it.
fn check_provider_signers(recipe: &Recipe<'_>, built: &Built, snapshots: &[Snapshot]) -> Result<(), PlanError> {
    if built.frozen.is_none() {
        return Ok(());
    }

    let listed = remote::implementation_signers(recipe)?;
    let created = |address: &Address| {
        snapshots.iter().any(|snapshot| {
            snapshot.address == *address && snapshot.before.lamports == 0 && snapshot.after.lamports > 0
        })
    };

    match built.signers.iter().find(|signer| !listed.contains(signer) && !created(signer)) {
        Some(signer) => Err(PlanError::ProviderSigner(*signer)),
        None => Ok(()),
    }
}

fn snapshots(checking: &Checking, result: &SimulationResult) -> Result<Vec<Snapshot>, PlanError> {
    if let Some(error) = &result.error {
        return Err(PlanError::Simulation { error: error.clone(), logs: result.logs.clone() });
    }

    if result.accounts.len() != checking.observe.len() {
        return Err(PlanError::NoAccounts);
    }

    Ok(checking
        .observe
        .iter()
        .zip(&checking.before)
        .zip(&result.accounts)
        .map(|((address, before), after)| Snapshot {
            address: *address,
            before: before.clone(),
            after: after.clone().unwrap_or_default(),
        })
        .collect())
}
