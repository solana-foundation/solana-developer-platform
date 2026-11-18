//! The read of a read interface (`DESIGN.md`, 4.20), with no IO. A static read takes each output
//! from account data, a program read from its builder's staged result, and a remote read from its
//! endpoint. A read lands nothing and proves nothing onchain.

use serde_json::{Map, Value};

use sdp_intents_engine::{value_len, Chain, EngineError, Payers, Recipe, Resolution};
use sdp_intents_render::{Column, Values};
use sdp_intents_spec::builder::StagedResult;
use sdp_intents_spec::{Address, RecipeKind};

use crate::read_json::encode_outputs;
use crate::remote::{self, RemoteCall};
use crate::segment::MAX_BUILDER_SIMULATIONS;
use crate::{Account, PlanError, Simulation, SimulationResult};

/// A read has no payer. The engine binds every recipe with payers, and no read recipe names one.
static NOBODY: Address = Address([0; 32]);

/// The lamports that a simulation gives a [`Funder::Simulated`] address: the scratch account's rent
/// and the fee, with room to spare.
const SIMULATED_FUNDS: u64 = 1_000_000_000;

/// The documents of one read, and who pays a program read's builder simulation.
#[derive(Clone, Copy, Debug)]
pub struct ReadRequest<'a> {
    pub interface: &'a [u8],
    pub implementation: &'a [u8],
    pub intent: &'a [u8],
    /// Who pays a program read's builder simulation. A static or remote read needs none.
    pub funder: Option<Funder>,
}

/// The fee payer of a builder simulation, which also pays the scratch account's rent.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Funder {
    /// An account that holds lamports on the chain. A simulator that cannot set state, such as an
    /// RPC, needs one.
    Account(Address),
    /// An address that the simulation gives lamports, for a simulator that sets state.
    Simulated(Address),
}

impl Funder {
    fn address(self) -> Address {
        match self {
            Self::Account(address) | Self::Simulated(address) => address,
        }
    }

    fn state(self) -> Vec<(Address, Account)> {
        match self {
            Self::Account(_) => Vec::new(),
            Self::Simulated(address) => {
                vec![(address, Account { owner: Address::default(), lamports: SIMULATED_FUNDS, data: Vec::new() })]
            }
        }
    }
}

/// What the caller does next for the reader.
#[derive(Debug)]
pub enum ReadStep {
    /// Fetch these accounts, then call `next` again.
    Fetch(Vec<Address>),
    /// Simulate the builder call and pass the result to `simulated`, then call `next` again.
    Simulate(Simulation),
    /// Call the endpoint and pass the `outputs` of its answer to `called`, then call `next` again.
    Call(RemoteCall),
    Done(Box<ReadResult>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReadResult {
    /// The interface's outputs in borsh, in order.
    pub outputs: Vec<u8>,
    /// The implementation's message, rendered with the outputs.
    pub message: String,
    /// The interface's display, rendered with the outputs.
    pub display: String,
    /// The mint and its decimals of each output with an `amount` display.
    pub amounts: Vec<ReadAmount>,
}

/// An output that is an amount of a mint.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReadAmount {
    pub output: u8,
    pub mint: Address,
    pub decimals: u8,
}

pub struct Reader<'a> {
    recipe: Recipe<'a>,
    funder: Option<Funder>,
    scratch: Address,
    extra_accounts: Vec<Address>,
    builder_simulations: usize,
    state: ReadState,
}

enum ReadState {
    Resolving,
    AwaitingBuilder {
        builder: Address,
    },
    AwaitingRemote,
    /// The outputs are read, and the reader renders them once the chain holds the mints that the
    /// templates name.
    Read(Vec<u8>),
    Finished,
}

impl<'a> Reader<'a> {
    /// `scratch` is any address that holds no account, where a builder simulation writes its result.
    pub fn new(request: ReadRequest<'a>, scratch: Address) -> Result<Self, PlanError> {
        let payers = Payers { fee: &NOBODY, rent: &NOBODY };
        let recipe = Recipe::parse(request.interface, request.implementation, request.intent, payers)?;

        if !recipe.interface().is_read() {
            return Err(PlanError::NotARead);
        }

        Ok(Self {
            recipe,
            funder: request.funder,
            scratch,
            extra_accounts: Vec::new(),
            builder_simulations: 0,
            state: ReadState::Resolving,
        })
    }

    pub fn next<C: Chain>(&mut self, chain: &C) -> Result<ReadStep, PlanError> {
        match core::mem::replace(&mut self.state, ReadState::Finished) {
            ReadState::Resolving => self.resolve(chain),
            ReadState::Read(outputs) => self.render(outputs, chain),
            awaiting @ (ReadState::AwaitingBuilder { .. } | ReadState::AwaitingRemote) => {
                self.state = awaiting;
                Err(PlanError::OutOfOrder)
            }
            ReadState::Finished => Err(PlanError::OutOfOrder),
        }
    }

    /// Takes the builder's result. A read's builder returns outputs and no instruction or signer.
    pub fn simulated(&mut self, result: SimulationResult) -> Result<(), PlanError> {
        let ReadState::AwaitingBuilder { builder } = core::mem::replace(&mut self.state, ReadState::Finished) else {
            return Err(PlanError::OutOfOrder);
        };

        if let Some(error) = result.error {
            return Err(PlanError::Simulation { error, logs: result.logs });
        }

        let return_data =
            result.return_data.filter(|data| data.program == builder).ok_or(PlanError::NoBuilderResult)?;
        let scratch = result.accounts.into_iter().next().flatten().ok_or(PlanError::NoScratch)?;

        self.state = match StagedResult::parse(&return_data.data, &scratch.data)? {
            StagedResult::Ready(ready) if ready.instruction_section()?.is_empty() && ready.signers()?.is_empty() => {
                ReadState::Read(ready.outputs()?.to_vec())
            }
            StagedResult::Ready(_) => return Err(PlanError::ReadBuilt),
            StagedResult::MoreAccounts(addresses) => {
                self.extra_accounts.extend_from_slice(addresses);
                ReadState::Resolving
            }
            StagedResult::Refused(refused) => {
                let text = |bytes: &[u8]| String::from_utf8_lossy(bytes).into_owned();

                return Err(PlanError::Refused { code: text(refused.code), message: text(refused.message) });
            }
        };

        Ok(())
    }

    /// Takes the `outputs` object of the endpoint's answer: each output by name, as JSON.
    pub fn called(&mut self, outputs: &Map<String, Value>) -> Result<(), PlanError> {
        let ReadState::AwaitingRemote = core::mem::replace(&mut self.state, ReadState::Finished) else {
            return Err(PlanError::OutOfOrder);
        };

        self.state = ReadState::Read(encode_outputs(self.recipe.interface(), outputs)?);

        Ok(())
    }

    /// A fetch that the recipe needs also asks for every account that it already resolved, and the
    /// mints that the templates name, so that a static read's accounts arrive in one call.
    fn resolve<C: Chain>(&mut self, chain: &C) -> Result<ReadStep, PlanError> {
        if let Resolution::Missing(missing) = self.recipe.resolve(chain)? {
            let needed: Vec<Address> = missing.addresses().copied().collect();
            let addresses =
                needed.into_iter().chain(self.known_accounts()?).fold(Vec::new(), |mut addresses, address| {
                    if chain.account(&address).is_none() && !addresses.contains(&address) {
                        addresses.push(address);
                    }

                    addresses
                });
            self.state = ReadState::Resolving;

            return Ok(ReadStep::Fetch(addresses));
        }

        match self.recipe.implementation().recipe()? {
            RecipeKind::Read => {
                let outputs = (0u8..)
                    .take(self.recipe.interface().outputs()?.len())
                    .map(|output| self.recipe.read_output(chain, output))
                    .collect::<Result<Vec<_>, _>>()?;

                self.render(outputs.concat(), chain)
            }
            RecipeKind::Program => self.simulate_builder(chain),
            RecipeKind::RemoteOutputs => {
                self.state = ReadState::AwaitingRemote;

                Ok(ReadStep::Call(remote::call(&self.recipe, 0)?))
            }
            _ => Err(PlanError::Engine(EngineError::ReadRecipe)),
        }
    }

    fn known_accounts(&self) -> Result<Vec<Address>, PlanError> {
        let table_len = self.recipe.implementation().accounts()?.len();
        let resolved = (0u8..).take(table_len).filter_map(|account| self.recipe.address(account).copied());
        let values = Values {
            recipe: &self.recipe,
            chain: &crate::AccountMap::default(),
            outputs: &[],
            intents: &[],
            stated_intent: None,
            names: &[],
        };

        Ok(resolved.chain(values.input_mints()?).collect())
    }

    fn simulate_builder<C: Chain>(&mut self, chain: &C) -> Result<ReadStep, PlanError> {
        if self.builder_simulations == MAX_BUILDER_SIMULATIONS {
            return Err(PlanError::TooManyRounds);
        }

        let funder = self.funder.ok_or(PlanError::NoFunder)?;
        let call = self.recipe.builder_call(chain, &self.extra_accounts)?;
        let builder = *call.program;
        let simulation =
            Simulation { state: funder.state(), ..Simulation::staged(&call, &[], funder.address(), self.scratch)? };

        self.builder_simulations = self.builder_simulations.saturating_add(1);
        self.state = ReadState::AwaitingBuilder { builder };

        Ok(ReadStep::Simulate(simulation))
    }

    /// Checks that the outputs are one value of each output's type, then renders both templates.
    fn render<C: Chain>(&mut self, outputs: Vec<u8>, chain: &C) -> Result<ReadStep, PlanError> {
        check_outputs(&self.recipe, &outputs)?;

        let values =
            Values { recipe: &self.recipe, chain, outputs: &outputs, intents: &[], stated_intent: None, names: &[] };
        let missing: Vec<Address> =
            values.amount_mints()?.into_iter().filter(|mint| chain.account(mint).is_none()).collect();

        if !missing.is_empty() {
            self.state = ReadState::Read(outputs);

            return Ok(ReadStep::Fetch(missing));
        }

        let message = values.render(self.recipe.implementation().message()?, Column::Message)?;
        let display = values.render(self.recipe.interface().display()?, Column::Display)?;
        let amounts = (0u8..)
            .take(self.recipe.interface().outputs()?.len())
            .filter_map(|output| values.output_amount_mint(output).transpose().map(|mint| (output, mint)))
            .map(|(output, mint)| {
                let mint = mint?;

                Ok(ReadAmount { output, mint, decimals: values.decimals(&mint)? })
            })
            .collect::<Result<Vec<_>, PlanError>>()?;

        Ok(ReadStep::Done(Box::new(ReadResult { outputs, message, display, amounts })))
    }
}

/// The outputs hold exactly one value of each output's type, in order.
fn check_outputs(recipe: &Recipe<'_>, outputs: &[u8]) -> Result<(), PlanError> {
    let rest = recipe.interface().outputs()?.iter().zip(0u8..).try_fold(outputs, |rest, (output, index)| {
        let len = value_len(output.value_type()?, rest).ok_or(PlanError::ReadOutput(index))?;

        rest.get(len..).ok_or(PlanError::ReadOutput(index))
    })?;

    match rest.is_empty() {
        true => Ok(()),
        false => Err(PlanError::ReadTrailing),
    }
}
