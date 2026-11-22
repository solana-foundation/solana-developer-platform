//! A compact invocation omits the portable intent header and document IDs.
//! The version accounts supply the IDs. Account references replace matching 32-byte values.
//! Expansion constructs the existing registry check ABI. Inner instructions remain in the invocation.

#![no_std]

extern crate alloc;

mod accounts;
mod invocation;
#[cfg(test)]
mod tests;

pub use invocation::{compact, Invocation, VersionIds, INTENT_PREFIX_LEN, VERSION_DOCUMENT_OFFSET};

pub const MAX_EXPANDED_CHECK: usize = 8192;
pub const FORMAT_VERSION: u8 = 1;

pub type WireResult<T> = Result<T, sdp_intents_spec::SpecError>;
