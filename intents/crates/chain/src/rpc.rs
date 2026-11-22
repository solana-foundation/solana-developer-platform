use std::sync::Arc;
use std::time::{Duration, Instant};

use solana_commitment_config::CommitmentConfig;
use solana_rpc_client::nonblocking::rpc_client::RpcClient;
use solana_signature::Signature;
use solana_transaction::versioned::VersionedTransaction;

use sdp_intents_client::rpc;
use sdp_intents_planner::{Simulation, SimulationResult};

use crate::cache::State;
use crate::calls::{Metered, RpcMethod};
use crate::subscriptions::Commands;

use crate::simulator;
use crate::{
    CacheLimits, CachedBlockhash, CachedRpc, ChainConfig, ChainError, FollowedRpc, Follower, Inner, RecentBlockhash,
    RpcCalls, SimulateIn, BLOCKHASH_MAX_AGE,
};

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

    pub(crate) async fn simulate_on_rpc(&self, simulation: &Simulation) -> Result<SimulationResult, ChainError> {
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
