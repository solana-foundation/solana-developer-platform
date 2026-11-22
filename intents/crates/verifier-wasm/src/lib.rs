//! The planner's verifier as a WebAssembly module, which `@sdp/intents-verifier` loads. A signer
//! runs it in its own process against its own RPC, so the service that planned a transaction does
//! not also verify it.
//!
//! The module does no IO. Each [`step`] takes a message and every account that the caller fetched
//! so far. It returns the accounts to fetch next, or what the message proves. The lookup tables
//! come first, because the message decodes only with them.
//!
//! allow-verbose: the input layout is a wire format that `@sdp/intents-verifier` builds bytes from.
//! The input is little-endian:
//!
//! ```text
//! u32 message_len, message
//! u32 account_count, then for each account:
//!   u8 address_len, address as base58
//!   u8 exists, and when it is 1:
//!     u8 owner_len, owner as base58, u64 lamports, u32 data_len, data
//! then, when the caller knows any, u32 intent_count, then for each intent:
//!   u32 intent_len, the whole intent document
//! ```
//!
//! A private intent goes onchain with its private inputs blanked, so its message renders from the
//! known intent that blanks to it.
//!
//! The output is JSON: `{ "fetch": [address] }`, `{ "verified": { message, intents, unverified } }`,
//! or `{ "error": { code, message } }`.

mod abi;
mod bunker;
mod input;
mod landed;
#[cfg(test)]
mod tests;
mod verification;

pub use abi::{bunker, input, landed, output, owner_messages, verify};
pub use input::{Input, InputError};
pub use verification::{step, Step, StepError};
