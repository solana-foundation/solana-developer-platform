//! The service's view of the chain: an account cache over RPC that subscriptions keep current, and
//! the simulations, blockhashes, and sends that the service needs.
//!
//! A cached account is served while a live subscription covers it, and otherwise for at most
//! `max_age`, about one slot. Concurrent requests for one account share one fetch. A failed fetch
//! stores nothing (`AGENTS.md`, "RPC is a budget").
//!
//! The state that outlives a request is bounded, and a request cannot add to the long-lived part:
//!
//! - The entries are bounded by bytes, and the least recently read go first (`entries.rs`).
//! - Only a [`Follower`] follows, pins, or lists accounts. [`CachedRpc::build`] returns the one
//!   follower of a cache, and a service gives it to its start-up read alone. The simulator follows
//!   the programs that it runs, in a set of fixed capacity (`follows.rs`).
//! - One task and one websocket hold every subscription (`subscriptions.rs`).
//! - Each RPC call spends from the budget of the request that makes it (`calls.rs`).
//!
//! Simulations run in process, in LiteSVM over the cache (`simulator.rs`), or on the RPC.

mod cache;
mod calls;
mod entries;
mod error;
mod follower;
mod follows;
mod history;
mod rpc;
mod simulator;
mod subscriptions;
#[cfg(test)]
mod tests;

pub use error::ChainError;

use std::sync::Arc;
use std::time::{Duration, Instant};

use solana_hash::Hash;

use sdp_intents_planner::Account;
use sdp_intents_spec::Address;

use crate::cache::State;
use crate::calls::Metered;
use crate::subscriptions::Commands;

pub use crate::cache::{CacheLimits, Footprint, Freshness};
pub use crate::calls::{counted, request_calls, Counted, RpcBudget, RpcCalls};
pub use crate::follows::{FollowFootprint, FollowLimits};
pub use crate::history::{Confirmed, Found, SearchBound, SearchLimit};

/// About one slot.
pub const DEFAULT_MAX_AGE: Duration = Duration::from_millis(400);

/// A blockhash serves plans for about 5 slots. It stays valid for about 150 blocks, so a plan
/// keeps most of its time to be signed.
pub const BLOCKHASH_MAX_AGE: Duration = Duration::from_secs(2);

/// A `confirmed` blockhash, and the last block height at which a transaction can use it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RecentBlockhash {
    pub blockhash: Hash,
    pub last_valid_block_height: u64,
}

struct CachedBlockhash {
    read_at: Instant,
    recent: RecentBlockhash,
}

/// The cache that every request reads. It cannot follow, pin, or list accounts.
#[derive(Clone)]
pub struct CachedRpc {
    inner: Arc<Inner>,
}

/// The one handle that follows, pins, and lists accounts. It is not `Clone`, and only
/// [`CachedRpc::build`] makes one.
pub struct Follower {
    inner: Arc<Inner>,
}

/// A cache and its follower.
pub struct FollowedRpc {
    pub chain: CachedRpc,
    pub follower: Follower,
}

/// How a cache reads and simulates, and the bounds of its state.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChainConfig {
    pub max_age: Duration,
    pub simulate_in: SimulateIn,
    pub limits: CacheLimits,
}

pub(crate) struct Inner {
    rpc: Metered,
    ws_url: String,
    max_age: Duration,
    state: std::sync::Mutex<State>,
    commands: Commands,
    simulator: Option<simulator::Simulator>,
    /// Held while a fetch runs, so that requests at once share one call.
    blockhash: tokio::sync::Mutex<Option<CachedBlockhash>>,
}

/// Where a simulation runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SimulateIn {
    /// LiteSVM in this process, over the cache.
    Process,
    /// `simulateTransaction` on the RPC.
    Rpc,
}

/// An account that a listing returned.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProgramAccount {
    pub address: Address,
    pub account: Account,
}

/// How many accounts a follow or a pin took, and how many a full set refused.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Admitted {
    pub taken: usize,
    pub refused: usize,
}
