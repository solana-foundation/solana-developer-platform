//! Plans intents over RPC, with no service. It answers the planner's fetches with
//! `getMultipleAccounts`, and its simulations with `simulateTransaction`.
//!
//! [`rpc`] holds the conversions, so a service with its own cache can answer the planner the same
//! way.
//!
//! ```no_run
//! # fn run(request: &sdp_intents_planner::PlanRequest<'_>) -> Result<(), sdp_intents_client::ClientError> {
//! let client = sdp_intents_client::Client::new("https://api.mainnet-beta.solana.com");
//! let prepared = client.prepare(request)?;
//! let compiled = prepared.compiled.as_ref().ok_or(sdp_intents_client::ClientError::Decode("no message".into()))?;
//! let known: Vec<&[u8]> = prepared.plan.intents.iter().map(|intent| intent.intent.as_slice()).collect();
//! let verified = client.verify_message(compiled.message.bytes(), &known, request.labels.as_ref())?;
//! assert_eq!(verified.message, prepared.plan.message);
//! # Ok(())
//! # }
//! ```

mod address;
mod client;
mod error;
pub mod json;
mod prepared;
pub mod relay;
pub mod remote;
pub mod rpc;
mod send;
#[cfg(test)]
mod tests;
mod verify;

pub use address::fresh_address;
pub use client::Client;
pub use error::ClientError;
pub use prepared::{instructions_only, plan_request, prepared, Compiled, Prepared};
pub use sdp_intents_check_call::{bunker, check_call, landed};
pub use sdp_intents_message as message;
pub use sdp_intents_message::{MessageError, MessageVersion, WireMessage};
pub use send::{sign, sign_message};
pub use solana_hash::Hash as Blockhash;
pub use solana_keypair::{read_keypair_file, Keypair};
pub use solana_signer::Signer;
