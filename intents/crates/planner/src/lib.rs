//! Turns an intent into a plan, with no IO. The planner returns each fetch, each simulation, and each
//! remote call that the plan needs, and its caller answers them. The client answers with RPC, and the service answers
//! from its cache and its own simulator. Both run the same planner.
//!
//! ```
//! use sdp_intents_planner::{
//!     Account, AccountMap, Plan, PlanError, PlanRequest, Planner, RemoteAnswer, RemoteCall, ShieldedCall, Simulation,
//!     SimulationResult, Step,
//! };
//! use sdp_intents_spec::Address;
//!
//! trait Rpc {
//!     fn get_multiple_accounts(&self, addresses: &[Address]) -> Vec<Option<Account>>;
//!     fn simulate(&self, simulation: &Simulation) -> SimulationResult;
//!     fn call(&self, call: &RemoteCall) -> RemoteAnswer;
//!     fn shield(&self, call: &ShieldedCall) -> RemoteAnswer;
//! }
//!
//! fn plan(rpc: &impl Rpc, request: &PlanRequest<'_>, scratch: Address) -> Result<Plan, PlanError> {
//!     let mut planner = Planner::new(request, scratch)?;
//!     let mut accounts = AccountMap::default();
//!
//!     loop {
//!         match planner.next(&accounts)? {
//!             Step::Fetch(addresses) => accounts.insert_fetched(&addresses, rpc.get_multiple_accounts(&addresses)),
//!             Step::Simulate(simulation) => planner.simulated(rpc.simulate(&simulation))?,
//!             Step::Call(call) => planner.called(rpc.call(&call))?,
//!             Step::Shield(call) => planner.called(rpc.shield(&call))?,
//!             Step::Done(plan) => return Ok(*plan),
//!         }
//!     }
//! }
//! ```
//!
//! A provider's signed transaction runs as its own message, of any version. Every other simulation,
//! such as a builder call, runs as a v1 transaction. A builder call runs as a v1 transaction that first creates scratch, then calls the builder with
//! scratch last. The simulation checks no signatures and lands nothing, so scratch needs no keypair
//! and no one pays its rent.

mod accounts;
mod bound_output;
mod error;
mod flow_step;
mod input_accounts;
mod instruction;
pub mod json;
mod labels;
mod landed;
mod onchain;
mod plan;
mod planner;
mod programs;
mod projection;
mod read;
mod read_json;
mod registry;
mod remote;
mod segment;
mod shielded;
mod simulation;
mod stated;
mod stated_build;
mod transaction;
mod verification;
use verification as verifier;
mod verify;
mod witness;

#[cfg(test)]
mod read_tests;
#[cfg(test)]
mod test_support;

pub use accounts::{Account, AccountMap};
pub use bound_output::{BoundOutputSearch, BoundOutputStep};
pub use error::{Limit, PlanError};
pub use flow_step::FlowStep;
pub use instruction::{AccountMeta, Instruction};
pub use labels::PlannedLabels;
pub use landed::{
    absence_text, landed_json, landed_mints, landed_outputs, LandedEvent, LandedIntent, LandedMessage, LandedMint,
    LandedOutput, LandedTransaction,
};

pub use plan::{Digests, Plan, PlannedIntent};
pub use planner::{PlanRequest, Planner, Step};
pub use programs::{ASSOCIATED_TOKEN_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM};
pub use read::{Funder, ReadAmount, ReadRequest, ReadResult, ReadStep, Reader};
pub use read_json::{outputs_json, outputs_with_amounts_json};
pub use registry::REGISTRY_PROGRAM;
pub use remote::{
    FrozenTransaction, InputValue, ProviderSignature, RemoteAnswer, RemoteBody, RemoteCall, RemoteInput, RemoteOutput,
    VerifiedProvider,
};

pub use sdp_intents_engine::{Absence, Landed, Payers, Scalar, TokenBalance};
pub use sdp_intents_render::{utc_time, with_decimals};
pub use shielded::{ShieldedCall, ShieldedCircuit, ShieldedLeg, ShieldedNote, ShieldedSpend};
pub use simulation::{FixedMessage, ReturnData, Simulation, SimulationResult};
pub use transaction::{Budget, RequiredSignature, SignerRole, Transaction, COMPUTE_BUDGET_PROGRAM};
pub use verifier::{
    verify_transaction, verify_transaction_labeled, VerifiedIntent, VerifiedTransaction, VerifyError, VerifyStep,
};

pub use witness::IndexedInstructionsWriter;

/// The compiled documents of one intent.
#[derive(Clone, Copy, Debug)]
pub struct IntentDocuments<'a> {
    pub interface: &'a [u8],
    pub implementation: &'a [u8],
    pub intent: &'a [u8],
    /// The intent that each intent output's accounts hold, in the order of the outputs.
    pub witnesses: &'a [Witness<'a>],
    /// When the intent states a flow, the flow's step intents, in order.
    pub stated_steps: &'a [Vec<u8>],
}

/// An intent that a recipe's accounts hold, such as a multisig's stored transaction, and the
/// account that pays its rent when it runs.
#[derive(Clone, Copy, Debug)]
pub struct Witness<'a> {
    pub interface: &'a [u8],
    pub implementation: &'a [u8],
    pub intent: &'a [u8],
    pub rent_payer: sdp_intents_spec::Address,
    /// When the witness is a flow, the flow's step intents, in order.
    pub steps: &'a [Vec<u8>],
}
