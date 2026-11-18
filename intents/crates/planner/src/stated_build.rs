//! The build of a stated intent, which the recipe's builder names as `{builder.intent}`
//! (`sdp_intents_spec::builder::StatedBuild`). A builder under CPI returns only a hash, so the planner
//! simulates the stated intent's builder at the top level, over its `MoreAccounts` rounds, and passes
//! its result. The recipe's builder checks it against the stated intent's builder
//! (`programs/squads-builder`). A static recipe's build holds only its outputs. A stated flow's build
//! holds each step's intent and build, in order. A step whose inputs the flow binds holds its
//! versions in place of its intent (`sdp_intents_spec::DerivedStepIntent`).

use sdp_intents_engine::{Chain, Payers, Recipe, Resolution};
use sdp_intents_spec::builder::{StagedResult, CARRIED, DERIVED, INLINE, PAYER_RENT_PLACEHOLDER};
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::{
    Address, DerivedStepIntent, Implementation, Intent, RecipeKind, StepVersions, REGISTRY_PROGRAM, VERSION_HEADER_LEN,
};

use crate::plan::Built;
use crate::registry::version_address;
use crate::segment::{Earlier, MAX_BUILDER_SIMULATIONS};
use crate::{PlanError, Simulation, SimulationResult};

pub(crate) enum StatedBuildStep {
    Fetch(Vec<Address>),
    Simulate(Simulation),
    /// The build as a borsh `Vec<u8>`.
    Built(Vec<u8>),
}

pub(crate) struct StatedBuildPlanner {
    /// The stated intent itself, and for a flow, each step after it.
    units: Vec<Unit>,
    /// The stated intent is a flow, whose build lists its steps.
    flow: Option<bool>,
    /// The unit that builds now.
    current: usize,
    builder_simulations: usize,
    awaiting: Option<Address>,
}

/// One intent that the build holds, and what its build found so far.
struct Unit {
    intent: Vec<u8>,
    versions: [Address; 2],
    documents: Option<[Vec<u8>; 2]>,
    extra_accounts: Vec<Address>,
    /// The addresses that the build's compact section names by index: the builder call's accounts,
    /// the rent payer, then the implementation's addresses (`sdp_intents_spec::builder::CompactSection`).
    references: Vec<Address>,
    build: Option<Vec<u8>>,
}

impl Unit {
    fn new(intent: &[u8]) -> Result<Self, PlanError> {
        let parsed = Intent::parse(intent)?;

        Ok(Self {
            intent: intent.to_vec(),
            versions: [
                version_address(DocumentKind::Interface, parsed.interface())?,
                version_address(DocumentKind::Implementation, parsed.implementation())?,
            ],
            documents: None,
            extra_accounts: Vec::new(),
            references: Vec::new(),
            build: None,
        })
    }
}

impl StatedBuildPlanner {
    /// `None` when the recipe states no intent. `steps` are the step intents of a stated flow.
    pub(crate) fn new(recipe: &Recipe<'_>, steps: &[Vec<u8>]) -> Result<Option<Self>, PlanError> {
        let Some(stated) = recipe.stated_intent()? else { return Ok(None) };
        let units = core::iter::once(stated.document).chain(steps.iter().map(Vec::as_slice)).map(Unit::new);

        Ok(Some(Self {
            units: units.collect::<Result<_, _>>()?,
            flow: None,
            current: 0,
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

        let missing: Vec<Address> = self
            .units
            .iter()
            .filter(|unit| unit.documents.is_none())
            .flat_map(|unit| unit.versions)
            .filter(|address| earlier.chain.account(address).is_none())
            .collect();

        if !missing.is_empty() {
            return Ok(StatedBuildStep::Fetch(missing));
        }

        for unit in self.units.iter_mut().filter(|unit| unit.documents.is_none()) {
            unit.documents = Some(documents_in(earlier.chain, &unit.versions)?);
        }

        let flow = self.flow()?;

        if !flow && self.units.len() > 1 {
            return Err(PlanError::StatedRecipe);
        }

        // A flow builds its steps, and the flow's own intent holds no build.
        let built_from = usize::from(flow);

        match self.units.iter().skip(built_from).position(|unit| unit.build.is_none()) {
            Some(pending) => {
                self.current = pending.saturating_add(built_from);

                self.build_unit(earlier, funder, scratch)
            }
            None => self.finished(flow).map(StatedBuildStep::Built),
        }
    }

    /// Takes the builder's result. `next` then returns the build, or the next simulation.
    pub(crate) fn simulated(&mut self, result: SimulationResult) -> Result<(), PlanError> {
        let builder = self.awaiting.take().ok_or(PlanError::OutOfOrder)?;
        let unit = self.units.get_mut(self.current).ok_or(PlanError::OutOfOrder)?;

        if let Some(error) = result.error {
            return Err(PlanError::Simulation { error, logs: result.logs });
        }

        let return_data =
            result.return_data.filter(|data| data.program == builder).ok_or(PlanError::NoBuilderResult)?;
        let scratch = result.accounts.into_iter().next().flatten().ok_or(PlanError::NoScratch)?;

        match StagedResult::parse(&return_data.data, &scratch.data)? {
            StagedResult::Ready(ready) if ready.signers()?.is_empty() => {
                let section = compact_section(ready.instruction_section()?, &unit.references)?;
                unit.build = Some(build_bytes(&section, ready.bumps()?, &unit.extra_accounts, ready.outputs()?)?);
                self.builder_simulations = 0;

                Ok(())
            }
            StagedResult::Ready(_) => Err(PlanError::StatedRecipe),
            StagedResult::MoreAccounts(addresses) => {
                unit.extra_accounts.extend_from_slice(addresses);

                Ok(())
            }
            StagedResult::Refused(refused) => {
                let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();

                Err(PlanError::Refused { code: text(refused.code), message: text(refused.message) })
            }
        }
    }

    /// Whether the stated intent is a flow, read once from its implementation.
    fn flow(&mut self) -> Result<bool, PlanError> {
        if let Some(flow) = self.flow {
            return Ok(flow);
        }

        let unit = self.units.first().ok_or(PlanError::OutOfOrder)?;
        let [_, implementation] = unit.documents.as_ref().ok_or(PlanError::OutOfOrder)?;
        let flow = sdp_intents_spec::Implementation::parse(implementation)?.recipe()? == RecipeKind::Flow;
        self.flow = Some(flow);

        Ok(flow)
    }

    /// A static recipe builds here. A program recipe's builder runs in a simulation.
    fn build_unit<C: Chain>(
        &mut self,
        earlier: &Earlier<'_, C>,
        funder: Address,
        scratch: Address,
    ) -> Result<StatedBuildStep, PlanError> {
        let unit = self.units.get_mut(self.current).ok_or(PlanError::OutOfOrder)?;
        let [interface, implementation] = unit.documents.as_ref().ok_or(PlanError::OutOfOrder)?;
        let nobody = Address::default();
        let mut recipe =
            Recipe::parse_published(interface, implementation, &unit.intent, Payers { fee: &nobody, rent: &nobody })?;

        if let Resolution::Missing(missing) = recipe.resolve(earlier.chain)? {
            return Ok(StatedBuildStep::Fetch(missing.addresses().copied().collect()));
        }

        match recipe.implementation().recipe()? {
            RecipeKind::Static => {
                let built = Built::from_static(&recipe, earlier.chain)?;
                unit.build = Some(build_bytes(&[], &[], &[], &built.outputs)?);

                self.next(earlier, funder, scratch)
            }
            RecipeKind::Program if self.builder_simulations == MAX_BUILDER_SIMULATIONS => Err(PlanError::TooManyRounds),
            RecipeKind::Program => {
                let call = recipe.builder_call(earlier.chain, &unit.extra_accounts)?;
                let simulation = Simulation {
                    state: earlier.state.to_vec(),
                    ..Simulation::staged(&call, earlier.instructions, funder, scratch)?
                };
                self.builder_simulations = self.builder_simulations.saturating_add(1);
                self.awaiting = Some(*call.program);
                unit.references = references(&recipe, call.accounts())?;

                Ok(StatedBuildStep::Simulate(simulation))
            }
            _ => Err(PlanError::StatedRecipe),
        }
    }

    /// The stated intent's build, or a flow's count of steps and each step's intent and build.
    fn finished(&self, flow: bool) -> Result<Vec<u8>, PlanError> {
        let bytes = match flow {
            false => self.units.first().and_then(|unit| unit.build.clone()).ok_or(PlanError::OutOfOrder)?,
            true => {
                let steps = self.units.get(1..).unwrap_or_default();
                let count = u32::try_from(steps.len()).map_err(|_| too_long(steps.len()))?;
                let listed = steps
                    .iter()
                    .zip(0u8..)
                    .map(|(step, position)| {
                        Ok([self.step_intent(step, position)?, step.build.clone().ok_or(PlanError::OutOfOrder)?]
                            .concat())
                    })
                    .collect::<Result<Vec<_>, PlanError>>()?;

                [count.to_le_bytes().to_vec(), listed.concat()].concat()
            }
        };

        listed(&bytes, 1)
    }
}

impl StatedBuildPlanner {
    /// The step's versions when its intent derives from the flow, or else its whole intent.
    fn step_intent(&self, step: &Unit, position: u8) -> Result<Vec<u8>, PlanError> {
        let flow = self.units.first().ok_or(PlanError::OutOfOrder)?;
        let [_, flow_implementation] = flow.documents.as_ref().ok_or(PlanError::OutOfOrder)?;

        match derived_step_versions(flow_implementation, &flow.intent, position, &step.intent)? {
            Some(versions) => Ok([&[DERIVED][..], &versions.to_bytes()].concat()),
            None => Ok([vec![CARRIED], listed(&step.intent, 1)?].concat()),
        }
    }
}

/// The step's exact versions when the flow binds every input of the step, so that its intent
/// derives from the flow (`sdp_intents_spec::DerivedStepIntent`). `None` when it does not.
pub(crate) fn derived_step_versions(
    flow_implementation: &[u8],
    flow_intent: &[u8],
    position: u8,
    step_intent: &[u8],
) -> Result<Option<StepVersions>, PlanError> {
    let intent = Intent::parse(step_intent)?;
    let versions =
        StepVersions { interface: intent.interface().version, implementation: intent.implementation().version };
    let derived = DerivedStepIntent {
        flow: Implementation::parse(flow_implementation)?,
        flow_intent: Intent::parse(flow_intent)?,
        step: position,
        versions,
    };
    let mut bytes = vec![0; derived.byte_len().unwrap_or(0)];

    Ok((derived.write(&mut bytes).is_ok() && bytes == step_intent).then_some(versions))
}

/// The builder call's accounts, the rent payer as the placeholder, then the implementation's
/// addresses. The planner's recipe has no payers, so an account at the default address stays out:
/// the builder that expands the section holds the vault there.
fn references<'a>(
    recipe: &Recipe<'_>,
    accounts: impl Iterator<Item = Result<sdp_intents_engine::BuiltAccount<'a>, sdp_intents_engine::EngineError>>,
) -> Result<Vec<Address>, PlanError> {
    let called = accounts.map(|account| account.map(|account| *account.address)).collect::<Result<Vec<_>, _>>()?;

    Ok(called
        .into_iter()
        .chain([PAYER_RENT_PLACEHOLDER])
        .chain(recipe.implementation().addresses()?.iter().copied())
        .collect())
}

/// The section with each address as a reference into `references`, or in full when they do not
/// hold it (`sdp_intents_spec::builder::CompactSection`).
fn compact_section(section: &[u8], references: &[Address]) -> Result<Vec<u8>, PlanError> {
    let address = |address: &[u8; 32]| {
        let found = references
            .iter()
            .take(usize::from(INLINE))
            .position(|reference| reference.0 == *address && *reference != Address::default());

        match found.and_then(|index| u8::try_from(index).ok()) {
            Some(index) => vec![index],
            None => [&[INLINE][..], address].concat(),
        }
    };
    let mut rest = section;
    let mut compact = Vec::new();

    while !rest.is_empty() {
        let (header, tail) = rest.split_first_chunk::<SECTION_HEADER_LEN>().ok_or(PlanError::NoBuilderResult)?;
        let (program, [num_accounts, low, high]) = header.split_at(32) else { return Err(PlanError::NoBuilderResult) };
        compact.extend(address(program.try_into().map_err(|_| PlanError::NoBuilderResult)?));
        compact.extend([*num_accounts, *low, *high]);

        let metas_len = usize::from(*num_accounts).saturating_mul(SECTION_META_LEN);
        let (metas, tail) = tail.split_at_checked(metas_len).ok_or(PlanError::NoBuilderResult)?;
        for meta in metas.as_chunks::<SECTION_META_LEN>().0 {
            let (meta_address, [role]) = meta.split_at(32) else { return Err(PlanError::NoBuilderResult) };
            compact.extend(address(meta_address.try_into().map_err(|_| PlanError::NoBuilderResult)?));
            compact.push(*role);
        }

        let (data, tail) =
            tail.split_at_checked(usize::from(u16::from_le_bytes([*low, *high]))).ok_or(PlanError::NoBuilderResult)?;
        compact.extend_from_slice(data);
        rest = tail;
    }

    Ok(compact)
}

/// An instruction header of a builder's section: the program, the account count, and the data length.
const SECTION_HEADER_LEN: usize = 32 + 1 + 2;
const SECTION_META_LEN: usize = 32 + 1;

/// Copies both documents out of the registry's version accounts.
fn documents_in<C: Chain>(chain: &C, versions: &[Address; 2]) -> Result<[Vec<u8>; 2], PlanError> {
    let document = |address: &Address| {
        let account = chain.account(address).ok_or(PlanError::Unresolved)?;
        let document = account.data.get(VERSION_HEADER_LEN..).filter(|_| *account.owner == REGISTRY_PROGRAM);

        document.map(<[u8]>::to_vec).ok_or(PlanError::NotAVersion(*address))
    };
    let [interface, implementation] = versions;

    Ok([document(interface)?, document(implementation)?])
}

fn build_bytes(section: &[u8], bumps: &[u8], extra: &[Address], outputs: &[u8]) -> Result<Vec<u8>, PlanError> {
    let extra: Vec<u8> = extra.iter().flat_map(|address| address.0).collect();

    Ok([listed(section, 1)?, listed(bumps, 1)?, listed(&extra, 32)?, listed(outputs, 1)?].concat())
}

/// `bytes`, which hold items of `item_len`, behind a `u32` count of items.
fn listed(bytes: &[u8], item_len: usize) -> Result<Vec<u8>, PlanError> {
    let count = bytes.len().checked_div(item_len).and_then(|count| u32::try_from(count).ok());
    let count = count.ok_or_else(|| too_long(bytes.len()))?;

    Ok([&count.to_le_bytes()[..], bytes].concat())
}

fn too_long(used: usize) -> PlanError {
    PlanError::DoesNotFit { limit: crate::Limit::Bytes, used, max: u32::MAX as usize }
}
