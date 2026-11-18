//! The witness of each intent output: the intent that the recipe's accounts hold, such as a
//! multisig's stored transaction. The planner resolves and builds it as it does any intent, with
//! its rent payer as both payers, and refuses it unless its instructions in message form hash to
//! the output. `verify_intent` checks the witness again (`programs/registry/src/verify/nested.rs`).
//! A witness's instructions do not run in the plan, so the planner simulates only its builder.

use sha2::{Digest as _, Sha256};

use sdp_intents_engine::{message_form, Chain, MessageInstruction, Payers, Recipe, Resolution};
use sdp_intents_render::{intent_outputs, Column, Values};
use sdp_intents_spec::wire::DocumentKind;
use sdp_intents_spec::{AccountRole, Address, RecipeKind};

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
    recipe: Recipe<'a>,
    intent: &'a [u8],
    expected: [u8; 32],
    extra_accounts: Vec<Address>,
    builder_simulations: usize,
    state: State,
}

enum State {
    Resolving,
    AwaitingBuilder { builder: Address },
    Built(Box<Built>),
    Finished,
}

impl<'a> WitnessPlanner<'a> {
    pub(crate) fn new(witness: &'a Witness<'a>, expected: [u8; 32]) -> Result<Self, PlanError> {
        let payers = Payers { fee: &witness.rent_payer, rent: &witness.rent_payer };
        let recipe = Recipe::parse(witness.interface, witness.implementation, witness.intent, payers)?;

        Ok(Self {
            recipe,
            intent: witness.intent,
            expected,
            extra_accounts: Vec::new(),
            builder_simulations: 0,
            state: State::Resolving,
        })
    }

    pub(crate) fn next<C: Chain>(
        &mut self,
        earlier: &Earlier<'_, C>,
        funder: Address,
        scratch: Address,
    ) -> Result<WitnessStep, PlanError> {
        match core::mem::replace(&mut self.state, State::Finished) {
            State::Resolving => self.resolve(earlier, funder, scratch),
            State::Built(built) => self.planned(*built, earlier),
            State::AwaitingBuilder { builder } => {
                self.state = State::AwaitingBuilder { builder };
                Err(PlanError::OutOfOrder)
            }
            State::Finished => Err(PlanError::OutOfOrder),
        }
    }

    pub(crate) fn simulated(&mut self, result: SimulationResult) -> Result<(), PlanError> {
        let State::AwaitingBuilder { builder } = core::mem::replace(&mut self.state, State::Finished) else {
            return Err(PlanError::OutOfOrder);
        };

        match crate::segment::staged(&self.recipe, builder, result)? {
            crate::segment::Staged::Ready(built) => self.state = State::Built(built),
            crate::segment::Staged::MoreAccounts(addresses) => {
                self.extra_accounts.extend(addresses);
                self.state = State::Resolving;
            }
        }

        Ok(())
    }

    fn resolve<C: Chain>(
        &mut self,
        earlier: &Earlier<'_, C>,
        funder: Address,
        scratch: Address,
    ) -> Result<WitnessStep, PlanError> {
        if let Resolution::Missing(missing) = self.recipe.resolve(earlier.chain)? {
            self.state = State::Resolving;

            return Ok(WitnessStep::Fetch(missing.addresses().copied().collect()));
        }

        match self.recipe.implementation().recipe()? {
            RecipeKind::Static => self.planned(Built::from_static(&self.recipe, earlier.chain)?, earlier),
            RecipeKind::Program if self.builder_simulations == MAX_BUILDER_SIMULATIONS => Err(PlanError::TooManyRounds),
            RecipeKind::Program => {
                let call = self.recipe.builder_call(earlier.chain, &self.extra_accounts)?;
                let builder = *call.program;
                let simulation = Simulation {
                    state: earlier.state.to_vec(),
                    ..Simulation::staged(&call, earlier.instructions, funder, scratch)?
                };
                self.builder_simulations = self.builder_simulations.saturating_add(1);
                self.state = State::AwaitingBuilder { builder };

                Ok(WitnessStep::Simulate(simulation))
            }
            _ => Err(PlanError::WitnessRecipe),
        }
    }

    /// Fetches the accounts that the witness's message reads, then compares and encodes it.
    fn planned<C: Chain>(&mut self, built: Built, earlier: &Earlier<'_, C>) -> Result<WitnessStep, PlanError> {
        if !intent_outputs(&self.recipe, &built.outputs)?.is_empty() {
            return Err(PlanError::NestedIntent);
        }

        if !built.signers.is_empty() {
            return Err(PlanError::WitnessRecipe);
        }

        let held = self.recipe.intent().options()?.assertions;
        let stored = match held {
            true => self.held(&built)?,
            false => built.instructions.clone(),
        };

        if message_form_hash(&stored)? != self.expected {
            return Err(PlanError::WitnessDiffers);
        }

        let values = Values {
            recipe: &self.recipe,
            chain: earlier.chain,
            outputs: &built.outputs,
            intents: &[],
            stated_intent: None,
        };
        let message_accounts = values.message_accounts()?;
        let missing: Vec<Address> =
            message_accounts.iter().filter(|address| earlier.chain.account(address).is_none()).copied().collect();

        if !missing.is_empty() {
            self.state = State::Built(Box::new(built));

            return Ok(WitnessStep::Fetch(missing));
        }

        let outcome = values.render(self.recipe.implementation().message()?, Column::Message)?;
        let guarantees = if held { values.guarantees()? } else { Vec::new() };
        let message = sdp_intents_render::nested_text(&outcome, &guarantees);
        let encoded = Encoded::new(&self.recipe, &self.extra_accounts, &stored, &message_accounts)?;

        Ok(WitnessStep::Planned(PlannedWitness {
            bytes: encoded.bytes(self.intent, &built)?,
            accounts: encoded.accounts,
            message,
        }))
    }

    /// The witness's instructions between the registry's held guards, as the stored transaction
    /// holds them (`sdp_intents_lighthouse::HeldGuards`).
    fn held(&self, built: &Built) -> Result<Vec<Instruction>, PlanError> {
        let named = built.instructions.iter().flat_map(|instruction| instruction.accounts.iter());
        let named = named.map(|meta| sdp_intents_lighthouse::Meta { address: meta.address, role: meta.role });
        let inputs = HeldGuardInputs { recipe: &self.recipe, intent: self.intent, outputs: &built.outputs };
        let calls = inputs.calls(named).map_err(PlanError::Guard)?;

        Ok([guard_instruction(calls.remember)]
            .into_iter()
            .chain(built.instructions.iter().cloned())
            .chain([guard_instruction(calls.check)])
            .collect())
    }
}

/// A held guard call as the planner's instruction.
pub(crate) fn guard_instruction(call: GuardCall) -> Instruction {
    let accounts = call.accounts.iter().map(|meta| AccountMeta { address: meta.address, role: meta.role }).collect();

    Instruction { program: call.program, accounts, data: call.data }
}

/// A witness's accounts and indexed instructions. The accounts after the two indexes and the two
/// versions start with the chain, and grow by each address that the instructions or the message
/// name.
struct Encoded {
    accounts: Vec<Address>,
    chain_len: u8,
    rent_payer: u8,
    instructions: Vec<u8>,
    bumps: Vec<u8>,
}

impl Encoded {
    fn new(
        recipe: &Recipe<'_>,
        extra_accounts: &[Address],
        instructions: &[Instruction],
        message_accounts: &[Address],
    ) -> Result<Self, PlanError> {
        let interface = recipe.interface().id();
        let implementation = recipe.implementation().id();
        let table_len = recipe.implementation().accounts()?.len();
        let table = (0u8..)
            .take(table_len)
            .map(|account| recipe.address(account).copied().ok_or(PlanError::Unresolved))
            .collect::<Result<Vec<_>, _>>()?;
        let chain: Vec<Address> = table.into_iter().chain(extra_accounts.iter().copied()).collect();
        let chain_len = u8::try_from(chain.len()).map_err(|_| too_many(chain.len()))?;

        let count = u8::try_from(instructions.len()).map_err(|_| too_many(instructions.len()))?;
        let mut indexed = Indexed { addresses: chain, bytes: vec![count] };
        instructions.iter().try_for_each(|instruction| indexed.push(instruction))?;
        message_accounts.iter().try_for_each(|address| indexed.index(*address).map(drop))?;
        let rent_payer = indexed.index(*recipe.payers().rent)?;

        let fixed = [
            index_address(DocumentKind::Interface, interface)?,
            index_address(DocumentKind::Implementation, implementation)?,
            version_address(DocumentKind::Interface, interface)?,
            version_address(DocumentKind::Implementation, implementation)?,
        ];
        let accounts: Vec<Address> = fixed.into_iter().chain(indexed.addresses).collect();

        if accounts.len() > usize::from(u8::MAX) {
            return Err(too_many(accounts.len()));
        }

        Ok(Self {
            accounts,
            chain_len,
            rent_payer,
            instructions: indexed.bytes,
            bumps: recipe.bumps()?.as_slice().to_vec(),
        })
    }

    /// The account count, `chain_len`, and `rent_payer`, then the intent, the outputs, the bumps,
    /// the builder's bumps, and the instructions, each a `Vec<u8>`.
    fn bytes(&self, intent: &[u8], built: &Built) -> Result<Vec<u8>, PlanError> {
        let accounts_len = u8::try_from(self.accounts.len()).map_err(|_| too_many(self.accounts.len()))?;
        let vecs = [intent, &built.outputs, &self.bumps, &built.builder_bumps, &self.instructions];
        let mut bytes = vec![accounts_len, self.chain_len, self.rent_payer];

        for vec in vecs {
            let len = u32::try_from(vec.len()).map_err(|_| too_many(vec.len()))?;
            bytes.extend_from_slice(&len.to_le_bytes());
            bytes.extend_from_slice(vec);
        }

        Ok(bytes)
    }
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
}

/// `verify_intent`'s nested intents: each witness, and whether a stated intent's two indexes end the
/// accounts.
pub(crate) struct DecodedNested<'d> {
    pub(crate) witnesses: Vec<DecodedWitness<'d>>,
    pub(crate) stated: bool,
}

/// A stated intent's interface index and implementation index.
pub(crate) const STATED_ACCOUNTS: usize = 2;

/// Reads the count of witnesses, each header and its five `Vec<u8>`, then the count of stated
/// intents and a stated intent's build.
pub(crate) fn decode_witnesses(nested: &[u8]) -> Option<DecodedNested<'_>> {
    let Some((&count, mut rest)) = nested.split_first() else {
        return Some(DecodedNested { witnesses: Vec::new(), stated: false });
    };

    let witnesses = (0..count)
        .map(|_| {
            let ([accounts_len, _chain_len, rent_payer], tail) =
                rest.split_first_chunk::<3>().map(|(header, tail)| (*header, tail))?;
            rest = tail;
            let intent = take_vec(&mut rest)?;
            let outputs = take_vec(&mut rest)?;
            (0..3).try_for_each(|_| take_vec(&mut rest).map(drop))?;

            Some(DecodedWitness {
                accounts_len: usize::from(accounts_len),
                rent_payer: usize::from(rent_payer),
                intent,
                outputs,
            })
        })
        .collect::<Option<Vec<_>>>()?;

    match rest {
        [0] => Some(DecodedNested { witnesses, stated: false }),
        [1, build @ ..] => {
            let mut build = build;
            take_vec(&mut build)?;

            build.is_empty().then_some(DecodedNested { witnesses, stated: true })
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
