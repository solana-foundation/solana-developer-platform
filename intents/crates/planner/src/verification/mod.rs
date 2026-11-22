//! Verifies a transaction offchain, as a signer does before it signs. It renders the plan message
//! from what the transaction proves, finds each intent's segment, and lists every instruction that no
//! segment holds. A signer compares the message with the one it signs, and shows each listed
//! instruction as it is.
//!
//! It reads each segment from its `verify_intent`: the intent, the outputs, the payers, the rent
//! cap, and the counts. `verify_intent` refuses values that differ from what it derives, so a
//! transaction that lands holds what the verifier read. It reads the documents from the registry's
//! version accounts, never from the service. Like the planner, it does no IO: each call returns the
//! accounts that it needs next, or the result.

use core::ops::Range;

use sdp_intents_spec::Address;

use crate::shielded::ShieldedSpend;
use crate::Instruction;
use sdp_intents_render::MessagePart;

mod decode;
mod error;
mod flow;
mod message;
mod transaction;

pub use error::VerifyError;
pub use transaction::{verify_transaction, verify_transaction_labeled};
/// A version account holds the 8-byte discriminator, the version, and the publish slot, then the
/// document.
/// `verify_intent` names the fee payer, the rent payer, the two indexes, then the interface version
/// and the implementation version, after the sysvar.
const FEE_PAYER: usize = 1;
const RENT_PAYER: usize = 2;
const INTERFACE_VERSION: usize = 5;
const IMPLEMENTATION_VERSION: usize = 6;

/// What the verifier needs next.
#[derive(Debug)]
pub enum VerifyStep {
    /// Fetch these accounts, then call [`verify_transaction`] again.
    Fetch(Vec<Address>),
    Done(Box<VerifiedTransaction>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedTransaction {
    /// The plan message as the transaction proves it: the payers, the priority fee, and each intent
    /// that has a `verify_intent`. An intent with no `verify_intent` is not in it, so a plan with one
    /// has a message that differs.
    pub message: String,
    pub intents: Vec<VerifiedIntent>,
    /// The positions of the instructions that no segment holds, other than ComputeBudget
    /// instructions.
    pub unverified: Vec<usize>,
}

/// Where one intent's segment is in the transaction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedIntent {
    pub verify: usize,
    /// The instructions that the implementation built.
    pub built: Range<usize>,
    /// `verify_intent` and every instruction after it that the segment holds.
    pub segment: Range<usize>,
    /// For a shielded recipe, the spend that the intent requires. `verify_intent` limits the built
    /// instructions to the pool, and the notes inside them are hidden, so only a signer that knows
    /// their plaintext can check them against this.
    pub spend: Option<ShieldedSpend>,
}

/// One `verify_intent`, read in place from its instruction.
struct DecodedVerify<'t> {
    position: usize,
    instruction: &'t Instruction,
    intent: &'t [u8],
    outputs: &'t [u8],
    /// The bumps that `verify_intent` derives the implementation's program addresses with.
    bumps: &'t [u8],
    rent_cap: u64,
    expires_at: u64,
    /// A flow step's position and the flow's intent, or empty.
    flow: &'t [u8],
    /// The witnesses of the intent outputs, whose accounts end the instruction's accounts.
    nested: &'t [u8],
    segment: Range<usize>,
    built: Range<usize>,
}

/// The accounts that a segment's message still needs, or the message.
enum Part {
    Missing(Vec<Address>),
    Rendered(Box<Rendered>),
}

/// An intent's part of the message, the cluster that its implementation is for, and the spend that
/// a shielded recipe requires.
struct Rendered {
    part: MessagePart,
    cluster: Address,
    shielded: Option<ShieldedPart>,
}

/// The spend that a shielded recipe requires, and the pool that its built instructions call.
struct ShieldedPart {
    spend: ShieldedSpend,
    pool: Address,
}
