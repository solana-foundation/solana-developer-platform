//! Compiles SDP definitions and intents from JSON to their binary form, and lints them.
//!
//! A [`Catalog`] compiles each document and keeps it, so that a later document can name it. Compile
//! the interfaces first, then the implementations, then the intents. A compile returns the bytes, or
//! a [`diagnostic::Report`] with every finding in the file.
//!
//! ```
//! use sdp_intents_compiler::diagnostic::Report;
//! use sdp_intents_compiler::Catalog;
//! use sdp_intents_spec::Address;
//!
//! fn compile_intent(interface: &str, implementation: &str, intent: &str) -> Result<Vec<u8>, Report> {
//!     let mut catalog = Catalog::default().with_publisher("solana.org", Address([7; 32]));
//!     catalog.compile_interface(interface)?;
//!     catalog.compile_implementation(implementation)?;
//!     catalog.compile_intent(intent).map(|intent| intent.bytes)
//! }
//! # let compiled = compile_intent(
//! #     include_str!("../../../definitions/solana.org/interfaces/token/transfer.json"),
//! #     include_str!("../../../definitions/solana.org/implementations/system/token/transfer.json"),
//! #     include_str!("../../../fixtures/intents/system-transfer.json"),
//! # );
//! # assert!(compiled.is_ok());
//! ```
//!
//! [`diagnostic::Report::render`] shows each finding with its file, line, column, and a caret under
//! the value, in the style of `rustc`. The compiler parses each document that it writes with the
//! view of `sdp-intents-spec`, so a document that compiles also parses onchain.

mod borsh;
mod catalog;
mod circuit;
mod decimal;
mod decompile;
pub mod diagnostic;
mod encoding;
mod envelope;
pub mod event_layout;
mod id;
mod implementation;
mod intent;
mod interface;
mod limits;
mod plan;
mod post_condition;
mod published;
mod reader;
mod reference;
mod resolve;
mod scope;
mod spans;
mod suggest;
mod template;
mod value_type;
mod writer;

#[cfg(test)]
mod test_support;

pub use catalog::Catalog;
pub use circuit::CompiledCircuit;
pub use decimal::{
    bound_outputs, decimal_mints, mint_decimals, with_base_units, with_zero_amounts, BoundMint, BoundOutput,
    MintAccount, MintDecimals,
};
pub use decompile::{
    decompile_circuit, decompile_implementation, decompile_intent, decompile_interface, DecompileError,
    IntentDocumentBytes, Organizations,
};
pub use id::{parse_version, Id, IdRange};
pub use implementation::{guarantee_text, CompiledImplementation};
pub use intent::CompiledIntent;
pub use interface::CompiledInterface;
pub use plan::{CompiledPlan, PlanOutput, PlanPayers, DEFAULT_VALID_FOR_SECONDS};
pub use published::PublishedError;
