//! The witness of each intent output: the intent that the recipe's accounts hold, such as a
//! multisig's stored transaction. The planner resolves and builds it as it does any intent, with
//! its rent payer as both payers, and refuses it unless its instructions in message form hash to
//! the output. `verify_intent` checks the witness again (`programs/registry/src/verify/nested.rs`).
//! A witness's instructions do not run in the plan, so the planner simulates only its builder.
//!
//! A witness of a flow holds each step as a part, and the stored transaction holds the parts'
//! instructions in order (`programs/registry/src/verify/witness_flow.rs`).

use sha2::{Digest as _, Sha256};

use sdp_intents_engine::{message_form, Chain, MessageInstruction, Payers, Recipe, Resolution};
use sdp_intents_render::{intent_outputs, Column, NestedText, Values};
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::{AccountRole, Address, Intent, RecipeKind, REGISTRY_PROGRAM, VERSION_HEADER_LEN};

use crate::plan::Built;
use crate::registry::{index_address, version_address};
use crate::segment::{Earlier, MAX_BUILDER_SIMULATIONS};
use crate::{AccountMeta, Instruction, PlanError, Simulation, SimulationResult, Witness};
use sdp_intents_lighthouse::{GuardCall, HeldGuardInputs};

/// A witness as `verify_intent` takes it.
#[derive(Clone, Debug)]
pub(crate) struct PlannedWitness {
    /// The witness's header and arguments, as `nested.rs` reads them.
    pub(crate) bytes: Vec<u8>,
    pub(crate) accounts: Vec<Address>,
    /// The witness's outcome, which the outer message shows in place of its output.
    pub(crate) message: String,
}

pub(crate) enum WitnessStep {
    Fetch(Vec<Address>),
    Simulate(Simulation),
    Planned(PlannedWitness),
}

pub(crate) struct WitnessPlanner<'a> {
    witness: &'a Witness<'a>,
    expected: [u8; 32],
    /// The witness itself, or each step of a witnessed flow.
    parts: Vec<PartPlan>,
    /// The witness is a flow, whose parts are its steps.
    flow: bool,
    /// The part whose builder runs.
    awaiting: Option<(usize, Address)>,
}

/// One intent whose instructions the stored transaction holds, and what its build found so far.
struct PartPlan {
    interface: Vec<u8>,
    implementation: Vec<u8>,
    intent: Vec<u8>,
    /// The version accounts that hold the documents, until they are read.
    versions: Option<[Address; 2]>,
    extra_accounts: Vec<Address>,
    builder_simulations: usize,
    built: Option<Built>,
}

impl PartPlan {
    fn recipe<'p>(&'p self, rent_payer: &'p Address) -> Result<Recipe<'p>, PlanError> {
        let payers = Payers { fee: rent_payer, rent: rent_payer };

        Ok(Recipe::parse(&self.interface, &self.implementation, &self.intent, payers)?)
    }

    /// The recipe with its accounts resolved, once the chain holds every account that it reads.
    fn resolved<'p, C: Chain>(&'p self, rent_payer: &'p Address, chain: &C) -> Result<Recipe<'p>, PlanError> {
        let mut recipe = self.recipe(rent_payer)?;

        match recipe.resolve(chain)? {
            Resolution::Missing(_) => Err(PlanError::Unresolved),
            _ => Ok(recipe),
        }
    }

    /// The part's instructions between the registry's held guards when it asks for assertions, as
    /// the stored transaction holds them (`sdp_intents_lighthouse::HeldGuards`).
    fn stored<C: Chain>(&self, rent_payer: &Address, chain: &C) -> Result<Vec<Instruction>, PlanError> {
        let built = self.built.as_ref().ok_or(PlanError::OutOfOrder)?;
        let recipe = self.resolved(rent_payer, chain)?;

        if !recipe.intent().options()?.assertions {
            return Ok(built.instructions.clone());
        }

        let named = built.instructions.iter().flat_map(|instruction| instruction.accounts.iter());
        let named = named.map(|meta| sdp_intents_lighthouse::Meta { address: meta.address, role: meta.role });
        let inputs = HeldGuardInputs { recipe: &recipe, intent: &self.intent, outputs: &built.outputs };
        let calls = inputs.calls(named).map_err(PlanError::Guard)?;

        Ok([guard_instruction(calls.remember)]
            .into_iter()
            .chain(built.instructions.iter().cloned())
            .chain([guard_instruction(calls.check)])
            .collect())
    }
}

impl<'a> WitnessPlanner<'a> {
    pub(crate) fn new(witness: &'a Witness<'a>, expected: [u8; 32]) -> Result<Self, PlanError> {
        let flow = sdp_intents_spec::Implementation::parse(witness.implementation)?.recipe()? == RecipeKind::Flow;
        let own = PartPlan {
            interface: witness.interface.to_vec(),
            implementation: witness.implementation.to_vec(),
            intent: witness.intent.to_vec(),
            versions: None,
            extra_accounts: Vec::new(),
            builder_simulations: 0,
            built: None,
        };
        let steps = witness.steps.iter().map(|intent| {
            let parsed = Intent::parse(intent)?;

            Ok(PartPlan {
                interface: Vec::new(),
                implementation: Vec::new(),
                intent: intent.clone(),
                versions: Some([
                    version_address(DocumentKind::Interface, parsed.interface())?,
                    version_address(DocumentKind::Implementation, parsed.implementation())?,
                ]),
                extra_accounts: Vec::new(),
                builder_simulations: 0,
                built: None,
            })
        });

        let parts = match flow {
            true => steps.collect::<Result<Vec<_>, PlanError>>()?,
            false if witness.steps.is_empty() => vec![own],
            false => return Err(PlanError::WitnessRecipe),
        };

        Ok(Self { witness, expected, parts, flow, awaiting: None })
    }

    pub(crate) fn next<C: Chain>(
        &mut self,
        earlier: &Earlier<'_, C>,
        funder: Address,
        scratch: Address,
    ) -> Result<WitnessStep, PlanError> {
        if self.awaiting.is_some() {
            return Err(PlanError::OutOfOrder);
        }

        let missing: Vec<Address> = self
            .parts
            .iter()
            .filter_map(|part| part.versions)
            .flatten()
            .filter(|address| earlier.chain.account(address).is_none())
            .collect();

        if !missing.is_empty() {
            return Ok(WitnessStep::Fetch(missing));
        }

        for part in self.parts.iter_mut() {
            if let Some([interface, implementation]) = part.versions.take() {
                part.interface = document(earlier.chain, &interface)?;
                part.implementation = document(earlier.chain, &implementation)?;
            }
        }

        match self.parts.iter().position(|part| part.built.is_none()) {
            Some(position) => self.build_part(position, earlier, funder, scratch),
            None => self.planned(earlier),
        }
    }

    pub(crate) fn simulated(&mut self, result: SimulationResult) -> Result<(), PlanError> {
        let (position, builder) = self.awaiting.take().ok_or(PlanError::OutOfOrder)?;
        let rent_payer = self.witness.rent_payer;
        let part = self.parts.get_mut(position).ok_or(PlanError::OutOfOrder)?;
        let staged = crate::segment::staged(&part.recipe(&rent_payer)?, builder, result)?;

        match staged {
            crate::segment::Staged::Ready(built) => part.built = Some(*built),
            crate::segment::Staged::MoreAccounts(addresses) => part.extra_accounts.extend(addresses),
        }

        Ok(())
    }

    fn build_part<C: Chain>(
        &mut self,
        position: usize,
        earlier: &Earlier<'_, C>,
        funder: Address,
        scratch: Address,
    ) -> Result<WitnessStep, PlanError> {
        let rent_payer = self.witness.rent_payer;
        let part = self.parts.get_mut(position).ok_or(PlanError::OutOfOrder)?;
        let mut recipe = part.recipe(&rent_payer)?;

        if let Resolution::Missing(missing) = recipe.resolve(earlier.chain)? {
            return Ok(WitnessStep::Fetch(missing.addresses().copied().collect()));
        }

        match recipe.implementation().recipe()? {
            RecipeKind::Static => {
                let built = Built::from_static(&recipe, earlier.chain)?;
                part.built = Some(built);

                self.next(earlier, funder, scratch)
            }
            RecipeKind::Program if part.builder_simulations == MAX_BUILDER_SIMULATIONS => Err(PlanError::TooManyRounds),
            RecipeKind::Program => {
                let call = recipe.builder_call(earlier.chain, &part.extra_accounts)?;
                let builder = *call.program;
                let simulation = Simulation {
                    state: earlier.state.to_vec(),
                    ..Simulation::staged(&call, earlier.instructions, funder, scratch)?
                };
                part.builder_simulations = part.builder_simulations.saturating_add(1);
                self.awaiting = Some((position, builder));

                Ok(WitnessStep::Simulate(simulation))
            }
            _ => Err(PlanError::WitnessRecipe),
        }
    }

    /// Fetches the accounts that the witness's message reads, then compares and encodes it.
    fn planned<C: Chain>(&mut self, earlier: &Earlier<'_, C>) -> Result<WitnessStep, PlanError> {
        let rent_payer = self.witness.rent_payer;
        let chain = earlier.chain;
        let stored = self.parts.iter().map(|part| part.stored(&rent_payer, chain)).collect::<Result<Vec<_>, _>>()?;

        for part in &self.parts {
            let built = part.built.as_ref().ok_or(PlanError::OutOfOrder)?;

            if !intent_outputs(&part.recipe(&rent_payer)?, &built.outputs)?.is_empty() {
                return Err(PlanError::NestedIntent);
            }

            if !built.signers.is_empty() {
                return Err(PlanError::WitnessRecipe);
            }
        }

        if message_form_hash(&stored.concat())? != self.expected {
            return Err(PlanError::WitnessDiffers);
        }

        let mut message_accounts = Vec::new();
        let mut messages = Vec::new();

        for part in &self.parts {
            let recipe = part.resolved(&rent_payer, chain)?;
            let built = part.built.as_ref().ok_or(PlanError::OutOfOrder)?;
            let values = Values {
                recipe: &recipe,
                chain: earlier.chain,
                outputs: &built.outputs,
                intents: &[],
                stated_intent: None,
            };
            let accounts = values.message_accounts()?;
            let missing: Vec<Address> =
                accounts.iter().filter(|address| earlier.chain.account(address).is_none()).copied().collect();

            if !missing.is_empty() {
                return Ok(WitnessStep::Fetch(missing));
            }

            let outcome = values.render(recipe.implementation().message()?, Column::Message)?;
            let guarantees = if recipe.intent().options()?.assertions { values.guarantees()? } else { Vec::new() };
            messages.push(NestedText { outcome, guarantees });
            message_accounts.extend(accounts);
        }

        let message = match self.flow {
            false => messages.iter().map(NestedText::text).collect(),
            true => sdp_intents_render::flow_text(&self.flow_outcome(earlier)?, &messages),
        };
        let encoded = Encoded::new(self, &stored, &message_accounts, chain)?;

        Ok(WitnessStep::Planned(PlannedWitness {
            bytes: encoded.bytes(self, chain)?,
            accounts: encoded.accounts,
            message,
        }))
    }

    /// The flow implementation's message with the flow's inputs.
    fn flow_outcome<C: Chain>(&self, earlier: &Earlier<'_, C>) -> Result<String, PlanError> {
        let payers = Payers { fee: &self.witness.rent_payer, rent: &self.witness.rent_payer };
        let recipe = Recipe::parse(self.witness.interface, self.witness.implementation, self.witness.intent, payers)?;
        let values = Values { recipe: &recipe, chain: earlier.chain, outputs: &[], intents: &[], stated_intent: None };

        Ok(values.render(recipe.implementation().message()?, Column::Message)?)
    }
}

/// A held guard call as the planner's instruction.
pub(crate) fn guard_instruction(call: GuardCall) -> Instruction {
    let accounts = call.accounts.iter().map(|meta| AccountMeta { address: meta.address, role: meta.role }).collect();

    Instruction { program: call.program, accounts, data: call.data }
}

/// The document in a version account that the registry owns.
fn document<C: Chain>(chain: &C, address: &Address) -> Result<Vec<u8>, PlanError> {
    let account = chain.account(address).ok_or(PlanError::Unresolved)?;
    let document = account.data.get(VERSION_HEADER_LEN..).filter(|_| *account.owner == REGISTRY_PROGRAM);

    document.map(<[u8]>::to_vec).ok_or(PlanError::NotAVersion(*address))
}

/// A witness's accounts and indexed instructions. The accounts after the two indexes and the two
/// versions start with each part's chain: a lone witness's table and a builder's last round, or for
/// each step of a flow, its two indexes and two versions and then its chain. They grow by each
/// address that the instructions or the messages name.
struct Encoded {
    accounts: Vec<Address>,
    chain_len: u8,
    rent_payer: u8,
    instructions: Vec<u8>,
    /// Each part's place in the accounts after the versions: its fixed accounts and its chain.
    places: Vec<PartPlace>,
}

#[derive(Clone, Copy)]
struct PartPlace {
    fixed: u8,
    chain_start: u8,
    chain_len: u8,
}

impl Encoded {
    fn new<C: Chain>(
        planner: &WitnessPlanner<'_>,
        stored: &[Vec<Instruction>],
        message_accounts: &[Address],
        chain: &C,
    ) -> Result<Self, PlanError> {
        let rent_payer = planner.witness.rent_payer;
        let mut addresses = Vec::new();
        let mut places = Vec::new();

        for part in &planner.parts {
            let recipe = part.resolved(&rent_payer, chain)?;
            let fixed = match planner.flow {
                true => fixed_accounts(&recipe)?.to_vec(),
                false => Vec::new(),
            };
            let table_len = recipe.implementation().accounts()?.len();
            let table = (0u8..)
                .take(table_len)
                .map(|account| recipe.address(account).copied().ok_or(PlanError::Unresolved))
                .collect::<Result<Vec<_>, _>>()?;
            let chain: Vec<Address> = table.into_iter().chain(part.extra_accounts.iter().copied()).collect();
            let byte = |position: usize| u8::try_from(position).map_err(|_| too_many(position));

            places.push(PartPlace {
                fixed: byte(addresses.len())?,
                chain_start: byte(addresses.len().saturating_add(fixed.len()))?,
                chain_len: byte(chain.len())?,
            });
            addresses.extend(fixed);
            addresses.extend(chain);
        }

        let chain_len = match planner.flow {
            true => 0,
            false => places.first().map_or(0, |place| place.chain_len),
        };
        let stored: Vec<&Instruction> = stored.iter().flatten().collect();
        let count = u8::try_from(stored.len()).map_err(|_| too_many(stored.len()))?;
        let mut indexed = Indexed { addresses, bytes: vec![count] };
        stored.iter().try_for_each(|instruction| indexed.push(instruction))?;
        message_accounts.iter().try_for_each(|address| indexed.index(*address).map(drop))?;
        let rent_payer = indexed.index(rent_payer)?;

        let own = planner.witness;
        let payers = Payers { fee: &own.rent_payer, rent: &own.rent_payer };
        let fixed = fixed_accounts(&Recipe::parse(own.interface, own.implementation, own.intent, payers)?)?;
        let accounts: Vec<Address> = fixed.into_iter().chain(indexed.addresses).collect();

        if accounts.len() > usize::from(u8::MAX) {
            return Err(too_many(accounts.len()));
        }

        Ok(Self { accounts, chain_len, rent_payer, instructions: indexed.bytes, places })
    }

    /// The account count, `chain_len`, and `rent_payer`, then the intent, the outputs, the bumps,
    /// the builder's bumps, the instructions, and a flow's steps, each a `Vec<u8>`. A lone witness's
    /// part fills the fields, and a flow's fields are empty but for its intent.
    fn bytes<C: Chain>(&self, planner: &WitnessPlanner<'_>, chain: &C) -> Result<Vec<u8>, PlanError> {
        let rent_payer = planner.witness.rent_payer;
        let parts = planner
            .parts
            .iter()
            .map(|part| {
                let built = part.built.as_ref().ok_or(PlanError::OutOfOrder)?;
                let bumps = part.resolved(&rent_payer, chain)?.bumps()?.as_slice().to_vec();

                Ok([part.intent.clone(), built.outputs.clone(), bumps, built.builder_bumps.clone()])
            })
            .collect::<Result<Vec<_>, PlanError>>()?;
        let empty = Vec::new();
        let (own, steps) = match planner.flow {
            false => {
                let [intent, outputs, bumps, builder_bumps] = parts.first().ok_or(PlanError::OutOfOrder)?;

                ([intent, outputs, bumps, builder_bumps], Vec::new())
            }
            true => {
                let steps = parts
                    .iter()
                    .zip(&self.places)
                    .zip(&planner.parts)
                    .map(|((vecs, place), part)| {
                        let count = part.stored(&rent_payer, chain)?.len();
                        let header = [
                            place.fixed,
                            place.chain_start,
                            place.chain_len,
                            u8::try_from(count).map_err(|_| too_many(count))?,
                        ];

                        Ok([
                            header.to_vec(),
                            vecs.iter().map(|vec| prefixed(vec)).collect::<Result<Vec<_>, _>>()?.concat(),
                        ]
                        .concat())
                    })
                    .collect::<Result<Vec<_>, PlanError>>()?;

                ([&planner.witness.intent.to_vec(), &empty, &empty, &empty], steps)
            }
        };
        let accounts_len = u8::try_from(self.accounts.len()).map_err(|_| too_many(self.accounts.len()))?;
        let [intent, outputs, bumps, builder_bumps] = own;
        let vecs = [intent.as_slice(), outputs, bumps, builder_bumps, &self.instructions, &steps.concat()];
        let mut bytes = vec![accounts_len, self.chain_len, self.rent_payer];

        for vec in vecs {
            bytes.extend_from_slice(&prefixed(vec)?);
        }

        Ok(bytes)
    }
}

/// An intent's two indexes and two versions.
fn fixed_accounts(recipe: &Recipe<'_>) -> Result<[Address; 4], PlanError> {
    let interface = recipe.interface().id();
    let implementation = recipe.implementation().id();

    Ok([
        index_address(DocumentKind::Interface, interface)?,
        index_address(DocumentKind::Implementation, implementation)?,
        version_address(DocumentKind::Interface, interface)?,
        version_address(DocumentKind::Implementation, implementation)?,
    ])
}

/// `bytes` behind a `u32` length.
fn prefixed(bytes: &[u8]) -> Result<Vec<u8>, PlanError> {
    let len = u32::try_from(bytes.len()).map_err(|_| too_many(bytes.len()))?;

    Ok([&len.to_le_bytes()[..], bytes].concat())
}

/// `IndexedInstructions` over `addresses`, which grows by each address it does not hold.
struct Indexed {
    addresses: Vec<Address>,
    bytes: Vec<u8>,
}

impl Indexed {
    fn index(&mut self, address: Address) -> Result<u8, PlanError> {
        let position = match self.addresses.iter().position(|known| *known == address) {
            Some(position) => position,
            None => {
                self.addresses.push(address);
                self.addresses.len().saturating_sub(1)
            }
        };

        u8::try_from(position).map_err(|_| too_many(position))
    }

    fn push(&mut self, instruction: &Instruction) -> Result<(), PlanError> {
        let program = self.index(instruction.program)?;
        let num_accounts =
            u8::try_from(instruction.accounts.len()).map_err(|_| too_many(instruction.accounts.len()))?;
        let data_len = u16::try_from(instruction.data.len()).map_err(|_| too_many(instruction.data.len()))?;
        self.bytes.extend_from_slice(&[program, num_accounts]);
        self.bytes.extend_from_slice(&data_len.to_le_bytes());

        for meta in &instruction.accounts {
            let index = self.index(meta.address)?;
            self.bytes.extend_from_slice(&[index, u8::from(meta.role)]);
        }

        self.bytes.extend_from_slice(&instruction.data);

        Ok(())
    }
}

fn too_many(used: usize) -> PlanError {
    PlanError::DoesNotFit { limit: crate::Limit::Accounts, used, max: usize::from(u8::MAX) }
}

impl MessageInstruction for Instruction {
    fn program(&self) -> Address {
        self.program
    }

    fn account_count(&self) -> usize {
        self.accounts.len()
    }

    fn account(&self, index: usize) -> Option<(Address, AccountRole)> {
        self.accounts.get(index).map(|meta| (meta.address, meta.role))
    }

    fn data(&self) -> &[u8] {
        &self.data
    }
}

pub(crate) fn message_form_hash(instructions: &[Instruction]) -> Result<[u8; 32], PlanError> {
    let mut hasher = Sha256::new();
    message_form(instructions, |piece| hasher.update(piece))?;

    Ok(hasher.finalize().into())
}

/// A witness as `verify_intent` holds it, before its accounts are sliced.
pub(crate) struct DecodedWitness<'d> {
    pub(crate) accounts_len: usize,
    pub(crate) rent_payer: usize,
    pub(crate) intent: &'d [u8],
    pub(crate) outputs: &'d [u8],
    /// A witnessed flow's steps (`programs/registry/src/verify/witness_flow.rs`), or empty.
    pub(crate) steps: &'d [u8],
}

/// One step of a witnessed flow, as `verify_intent` holds it.
pub(crate) struct DecodedStep<'d> {
    /// The position of the step's two indexes and two versions in the accounts after the versions.
    pub(crate) fixed: usize,
    pub(crate) intent: &'d [u8],
    pub(crate) outputs: &'d [u8],
}

/// Each step of a witnessed flow, in order.
pub(crate) fn decode_steps(mut steps: &[u8]) -> Option<Vec<DecodedStep<'_>>> {
    let mut decoded = Vec::new();

    while let Some(([fixed, _chain_start, _chain_len, _instructions], tail)) =
        steps.split_first_chunk::<4>().map(|(header, tail)| (*header, tail))
    {
        steps = tail;
        let intent = take_vec(&mut steps)?;
        let outputs = take_vec(&mut steps)?;
        (0..2).try_for_each(|_| take_vec(&mut steps).map(drop))?;
        decoded.push(DecodedStep { fixed: usize::from(fixed), intent, outputs });
    }

    steps.is_empty().then_some(decoded)
}

/// `verify_intent`'s nested intents: each witness, then how many stated intents' indexes end the
/// accounts, and the stated intent's build as a borsh `Vec<u8>`.
pub(crate) struct DecodedNested<'d> {
    pub(crate) witnesses: Vec<DecodedWitness<'d>>,
    pub(crate) stated_intents: usize,
    pub(crate) stated_build: Option<&'d [u8]>,
}

impl DecodedNested<'_> {
    /// Each stated intent's interface index and implementation index.
    pub(crate) fn stated_accounts(&self) -> usize {
        self.stated_intents.saturating_mul(2)
    }
}

/// Reads the count of witnesses, each header and its six `Vec<u8>`, then the count of stated
/// intents and a stated intent's build.
pub(crate) fn decode_witnesses(nested: &[u8]) -> Option<DecodedNested<'_>> {
    let Some((&count, mut rest)) = nested.split_first() else {
        return Some(DecodedNested { witnesses: Vec::new(), stated_intents: 0, stated_build: None });
    };

    let witnesses = (0..count)
        .map(|_| {
            let ([accounts_len, _chain_len, rent_payer], tail) =
                rest.split_first_chunk::<3>().map(|(header, tail)| (*header, tail))?;
            rest = tail;
            let intent = take_vec(&mut rest)?;
            let outputs = take_vec(&mut rest)?;
            (0..3).try_for_each(|_| take_vec(&mut rest).map(drop))?;
            let steps = take_vec(&mut rest)?;

            Some(DecodedWitness {
                accounts_len: usize::from(accounts_len),
                rent_payer: usize::from(rent_payer),
                intent,
                outputs,
                steps,
            })
        })
        .collect::<Option<Vec<_>>>()?;

    match rest {
        [0] => Some(DecodedNested { witnesses, stated_intents: 0, stated_build: None }),
        [stated_intents, build @ ..] => {
            let mut tail = build;
            take_vec(&mut tail)?;

            tail.is_empty().then_some(DecodedNested {
                witnesses,
                stated_intents: usize::from(*stated_intents),
                stated_build: Some(build),
            })
        }
        _ => None,
    }
}

/// A borsh `Vec<u8>` from the front of `rest`.
fn take_vec<'d>(rest: &mut &'d [u8]) -> Option<&'d [u8]> {
    let (len, tail) = rest.split_first_chunk::<4>()?;
    let (bytes, tail) = tail.split_at_checked(usize::try_from(u32::from_le_bytes(*len)).ok()?)?;
    *rest = tail;

    Some(bytes)
}
