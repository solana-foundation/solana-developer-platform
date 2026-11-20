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
mod follows;
mod history;
mod simulator;
mod subscriptions;

use std::sync::Arc;
use std::time::{Duration, Instant};

use solana_account_decoder_client_types::UiAccountEncoding;
use solana_commitment_config::CommitmentConfig;
use solana_hash::Hash;
use solana_rpc_client::nonblocking::rpc_client::RpcClient;
use solana_rpc_client_api::config::{RpcAccountInfoConfig, RpcProgramAccountsConfig};
use solana_rpc_client_api::filter::{Memcmp, RpcFilterType};
use solana_signature::Signature;
use solana_transaction::versioned::VersionedTransaction;

use sdp_intents_client::rpc;
use sdp_intents_planner::{Account, Simulation, SimulationResult};
use sdp_intents_spec::Address;

use crate::cache::State;
use crate::calls::{Metered, RpcMethod};
use crate::follows::Admission;
use crate::subscriptions::{Command, Commands};

pub use crate::cache::{CacheLimits, Footprint, Freshness};
pub use crate::calls::{counted, Counted, RpcBudget, RpcCalls};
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

/// A failed RPC call, as text, so that every request that shares a fetch gets the same error.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChainError {
    Rpc(String),
    /// The RPC answer does not decode, or a transaction does not compile.
    Decode(String),
    /// The request spent its budget of RPC calls, so the call was not made.
    BudgetExceeded {
        limit: u64,
    },
}

impl CachedRpc {
    /// Reads at `processed`. `ws_url` serves the subscriptions. The cache has no follower.
    pub fn new(rpc_url: &str, ws_url: &str, max_age: Duration, simulate_in: SimulateIn) -> Self {
        let rpc = RpcClient::new_with_commitment(rpc_url.to_owned(), CommitmentConfig::processed());

        Self::with_client(rpc, ws_url, max_age, simulate_in)
    }

    /// A cache with no follower.
    pub fn with_client(rpc: RpcClient, ws_url: &str, max_age: Duration, simulate_in: SimulateIn) -> Self {
        Self::build(rpc, ws_url, ChainConfig { max_age, simulate_in, limits: CacheLimits::DEFAULT }).chain
    }

    /// A cache over the RPC at `rpc_url`, which it reads at `processed`, and its one follower.
    pub fn connect(rpc_url: &str, ws_url: &str, config: ChainConfig) -> FollowedRpc {
        let rpc = RpcClient::new_with_commitment(rpc_url.to_owned(), CommitmentConfig::processed());

        Self::build(rpc, ws_url, config)
    }

    /// A cache and its one follower.
    pub fn build(rpc: RpcClient, ws_url: &str, config: ChainConfig) -> FollowedRpc {
        let inner = Inner {
            rpc: Metered::new(rpc),
            ws_url: ws_url.to_owned(),
            max_age: config.max_age,
            state: std::sync::Mutex::new(State::new(&config.limits)),
            commands: Commands::new(),
            simulator: (config.simulate_in == SimulateIn::Process)
                .then(|| simulator::Simulator::new(config.limits.simulator_bytes)),
            blockhash: tokio::sync::Mutex::new(None),
        };
        let inner = Arc::new(inner);

        FollowedRpc { chain: Self { inner: Arc::clone(&inner) }, follower: Follower { inner } }
    }

    pub fn calls(&self) -> RpcCalls {
        self.inner.rpc.snapshot()
    }

    /// Simulates on the RPC with signatures unchecked and the blockhash replaced, as the client does.
    /// Whether the service simulates in LiteSVM, which can start a simulation from a stated account.
    pub fn simulates_in_process(&self) -> bool {
        self.inner.simulator.is_some()
    }

    async fn simulate_on_rpc(&self, simulation: &Simulation) -> Result<SimulationResult, ChainError> {
        if !simulation.state.is_empty() {
            return Err(ChainError::Decode("an RPC cannot simulate from a projected state".to_owned()));
        }

        let transaction = rpc::simulation_transaction(simulation)?;
        let client = self.inner.rpc.client(self.inner.rpc.spend(RpcMethod::SimulateTransaction, 1)?);
        let response =
            client.simulate_transaction_with_config(&transaction, rpc::simulation_config(simulation)).await?;

        Ok(rpc::simulation_result(response.value)?)
    }

    /// A `confirmed` blockhash, as a signer needs, at most [`BLOCKHASH_MAX_AGE`] old.
    pub async fn latest_blockhash(&self) -> Result<RecentBlockhash, ChainError> {
        let mut cached = self.inner.blockhash.lock().await;

        if let Some(cached) = cached.as_ref().filter(|cached| cached.read_at.elapsed() < BLOCKHASH_MAX_AGE) {
            return Ok(cached.recent);
        }

        let client = self.inner.rpc.client(self.inner.rpc.spend(RpcMethod::GetLatestBlockhash, 1)?);
        let read_at = Instant::now();
        let (blockhash, last_valid_block_height) =
            client.get_latest_blockhash_with_commitment(CommitmentConfig::confirmed()).await?;
        let recent = RecentBlockhash { blockhash, last_valid_block_height };
        *cached = Some(CachedBlockhash { read_at, recent });

        Ok(recent)
    }

    /// The `confirmed` block height, against which a blockhash's `last_valid_block_height` expires.
    pub async fn block_height(&self) -> Result<u64, ChainError> {
        let client = self.inner.rpc.client(self.inner.rpc.spend(RpcMethod::GetBlockHeight, 1)?);

        Ok(client.get_block_height_with_commitment(CommitmentConfig::confirmed()).await?)
    }

    /// Sends a signed transaction and waits until it is confirmed.
    pub async fn send(&self, transaction: &VersionedTransaction) -> Result<Signature, ChainError> {
        let client = self.inner.rpc.client(self.inner.rpc.spend(RpcMethod::SendTransaction, 1)?);

        Ok(client.send_and_confirm_transaction(transaction).await?)
    }
}

impl Follower {
    /// Reads `addresses` once, then follows each, and the program data of each upgradeable program
    /// among them. Past the capacity of the start-up set, an account is refused, and the cache
    /// serves it within `max_age`.
    pub async fn follow(&self, addresses: &[Address]) -> Result<Admitted, ChainError> {
        let chain = CachedRpc { inner: Arc::clone(&self.inner) };
        let fetched = chain.accounts(addresses, Freshness::Live).await?;
        let accounts: std::collections::HashMap<Address, Option<Account>> =
            addresses.iter().copied().zip(fetched).collect();
        let found = simulator::Programs::of(&accounts);
        let all: Vec<Address> = addresses.iter().chain(found.program_data()).copied().collect();

        let admissions: Vec<(Address, Admission)> = {
            let mut state = self.inner.state();
            all.iter().map(|address| (*address, state.follows.follow(*address))).collect()
        };
        let added: Vec<Address> = admissions
            .iter()
            .filter(|(_, admission)| *admission == Admission::Added)
            .map(|(address, _)| *address)
            .collect();
        let refused = admissions.iter().filter(|(_, admission)| *admission == Admission::Full).count();

        if !added.is_empty() {
            self.inner.command(Command::Follow(added));
        }

        Ok(Admitted { taken: all.len().saturating_sub(refused), refused })
    }

    /// Reads `addresses` once, and serves each that exists at any age after. Only an account that
    /// never changes while it exists is pinned, such as a registry version account.
    pub async fn pin(&self, addresses: &[Address]) -> Result<Admitted, ChainError> {
        let chain = CachedRpc { inner: Arc::clone(&self.inner) };
        let fetched = chain.accounts(addresses, Freshness::Published).await?;
        let existing: Vec<Address> = addresses
            .iter()
            .zip(&fetched)
            .filter(|(_, account)| account.is_some())
            .map(|(address, _)| *address)
            .collect();

        let mut state = self.inner.state();
        let refused = existing.iter().filter(|address| state.follows.pin(**address) == Admission::Full).count();

        Ok(Admitted { taken: existing.len().saturating_sub(refused), refused })
    }

    /// Every account of `program` whose data starts with `discriminator`, which one
    /// `getProgramAccounts` call lists. The cache does not hold them.
    pub async fn program_accounts(
        &self,
        program: &Address,
        discriminator: &[u8],
    ) -> Result<Vec<ProgramAccount>, ChainError> {
        let config = RpcProgramAccountsConfig {
            filters: Some(vec![RpcFilterType::Memcmp(Memcmp::new_base58_encoded(0, discriminator))]),
            account_config: RpcAccountInfoConfig {
                encoding: Some(UiAccountEncoding::Base64),
                commitment: Some(CommitmentConfig::processed()),
                ..RpcAccountInfoConfig::default()
            },
            ..RpcProgramAccountsConfig::default()
        };
        let client = self.inner.rpc.client(self.inner.rpc.spend(RpcMethod::GetProgramAccounts, 1)?);
        let listed = client.get_program_ui_accounts_with_config(&rpc::solana_address(*program), config).await?;

        listed
            .iter()
            .map(|(key, account)| {
                Ok(ProgramAccount { address: Address(key.to_bytes()), account: rpc::ui_account(account)? })
            })
            .collect()
    }
}

impl From<solana_rpc_client_api::client_error::Error> for ChainError {
    fn from(error: solana_rpc_client_api::client_error::Error) -> Self {
        Self::Rpc(error.to_string())
    }
}

impl From<sdp_intents_client::ClientError> for ChainError {
    fn from(error: sdp_intents_client::ClientError) -> Self {
        Self::Decode(error.to_string())
    }
}

impl core::fmt::Display for ChainError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::Rpc(error) => write!(f, "the RPC call failed: {error}"),
            Self::Decode(error) => write!(f, "the RPC answer does not decode: {error}"),
            Self::BudgetExceeded { limit } => write!(f, "the request spent its budget of {limit} RPC calls"),
        }
    }
}

impl std::error::Error for ChainError {}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use solana_rpc_client::mock_sender::MocksMap;
    use solana_rpc_client_api::request::RpcRequest;

    use super::*;

    /// Two plans within the age share one `getLatestBlockhash`.
    #[tokio::test]
    async fn plans_share_a_recent_blockhash() {
        let answer = json!({ "context": { "slot": 1 }, "value": { "blockhash": Hash::new_from_array([7; 32]).to_string(), "lastValidBlockHeight": 150 } });
        let mocks: MocksMap = [(RpcRequest::GetLatestBlockhash, answer)].into_iter().collect();
        let rpc = CachedRpc::with_client(
            RpcClient::new_mock_with_mocks_map("fails", mocks),
            "ws://unused",
            DEFAULT_MAX_AGE,
            SimulateIn::Rpc,
        );

        let first = rpc.latest_blockhash().await.unwrap();
        let second = rpc.latest_blockhash().await.unwrap();

        assert_eq!(first, second);
        assert_eq!(first.last_valid_block_height, 150);
        assert_eq!(rpc.calls().get_latest_blockhash, 1);
    }
}
