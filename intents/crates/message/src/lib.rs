//! Solana messages of each version: legacy, v0, and v1. A message decodes to the planner's
//! [`sdp_intents_planner::Transaction`], and a transaction compiles to a message of any version.
//!
//! A v0 message names some accounts through lookup tables. [`WireMessage::lookup_tables`] gives the
//! tables, and the caller fetches them, so decoding does no IO. A legacy or v0 message sets its
//! budget with ComputeBudget instructions. Those instructions stay in the decoded transaction, so
//! each position is the one that the instructions sysvar gives onchain.
//!
//! The crate makes no RPC calls, so it also builds for WebAssembly.

mod budget;
mod convert;
mod error;
mod landed;
mod lookup;
#[cfg(test)]
mod tests;
mod transaction;
mod wire;

pub use convert::{planner_instruction, solana_address, solana_instruction, v1_message};
pub use error::MessageError;
pub use landed::LandedKeys;
pub use lookup::LookupTable;
pub use transaction::{read_transaction, SignedMessage};
pub use wire::{MessageVersion, WireMessage};
