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
pub use intent::{checks_text, flow_text, network_name, printable, sol, MessagePart};
pub use names::Name;
pub use stated::{stated_flow_message, stated_intent_message, stated_step_intent, StatedIntent};
pub use template::{base58, with_decimals, Column};
pub use time::utc_time;
pub use values::{intent_outputs, Reader, Table, Typed, Value, Values, UNBOUND};
