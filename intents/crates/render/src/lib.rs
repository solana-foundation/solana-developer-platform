//! The text of an intent that a signer reads: each value that a template names, the template
//! rendered with them, and the intent's part of a message. The planner, the verifier, and the
//! programs that check a signed message all render with this crate, so each produces the same bytes.
//!
//! The crate allocates, and has no IO, so it builds for a program.

#![no_std]

extern crate alloc;

mod error;
mod intent;
mod names;
mod stated;
mod template;
mod time;
mod values;

pub use error::RenderError;
pub use intent::{
    bunker_private_suffix, bunker_suffix, bunker_transfer_text, checks_text, flow_text, printable, sol, MessagePart,
    RecentSlot, TransferValues, BUNKER_FLOAT_NOTE, RECENT_HASH_CHARS,
};
pub use names::{bunker_vault_name, Name, BUNKER_PROGRAM, BUNKER_VAULT_LABEL, BUNKER_VAULT_SEED};
pub use stated::{stated_flow_message, stated_intent_message, stated_step_intent, StatedIntent};
pub use template::{base58, with_decimals, Column};
pub use time::utc_time;
pub use values::{intent_outputs, Reader, Table, Typed, Value, Values};
