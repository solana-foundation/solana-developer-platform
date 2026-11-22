//! Plans one intent's segment of the transaction. Each simulation runs the earlier segments first,
//! so a builder, the rendered values, and the checks read the state after them.
//!
//! A segment takes one simulation of the whole segment: `verify_intent`, the Lighthouse instructions
//! (`onchain.rs`), and the built instructions. Its onchain checks hold a placeholder rent cap,
//! because only the simulation shows the rent. The planner checks the postconditions and the payer
//! rules against it, then builds the onchain checks again with the rent that it measured. The
//! landed transaction differs from the simulated one only in that number, and a smaller cap that
//! the rent fits passes the same way.

use sdp_intents_engine::Recipe;
use sdp_intents_spec::Address;

use crate::labels::PlannedLabels;
use crate::onchain::OnchainChecks;
use crate::plan::{Built, PlannedIntent};
use crate::remote::RemoteCall;
use crate::shielded::{ShieldedCall, ShieldedSpend};
use crate::stated_build::StatedBuildPlanner;
use crate::witness::WitnessPlanner;
use crate::{Account, Digests, FrozenTransaction, Instruction, RequiredSignature, Simulation, Witness};
use sdp_intents_render::MessagePart;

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

mod construction;
mod result;
mod simulation;
pub(crate) use construction::{staged, Staged};
