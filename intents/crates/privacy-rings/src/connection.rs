use solana_address::Address;
use spr_client::user_registry::{register_if_absent, StrictRegistration};
use spr_client::{ProverClient, SolanaRpc, SprClient, SprIndexer};

use crate::{error::error, ShieldedError, ShieldedWallet};
/// The services that a shielded spend reads, and the pool tree that new notes go into.
#[derive(Clone, Debug)]
pub struct Endpoints {
    pub rpc: String,
    pub indexer: String,
    pub prover: String,
    pub tree: Address,
}

/// A connection to a privacy ring's RPC, indexer, and prover.
pub struct Shielded {
    pub(crate) client: SprClient<SolanaRpc>,
    pub(crate) indexer: SprIndexer,
    pub(crate) tree: Address,
}

impl Shielded {
    pub fn connect(endpoints: &Endpoints) -> Self {
        let client = SprClient::new(
            SolanaRpc::new(endpoints.rpc.clone()),
            SprIndexer::new(&endpoints.indexer),
            ProverClient::new(endpoints.prover.clone()),
        );

        Self { client, indexer: SprIndexer::new(&endpoints.indexer), tree: endpoints.tree }
    }

    /// Writes the wallet's registry record, which maps its Solana address to its shielded address,
    /// when it has none. A sender that knows only the Solana address finds the recipient here.
    pub fn register(&self, wallet: &ShieldedWallet) -> Result<(), ShieldedError> {
        match register_if_absent(self.client.rpc(), &wallet.funding, &wallet.keypair)
            .map_err(|cause| error("register")(&cause))?
        {
            StrictRegistration::Written(_) | StrictRegistration::Current => Ok(()),
            _ => Err(ShieldedError("the registry holds other shielded keys for this wallet".to_owned())),
        }
    }

    pub fn client(&self) -> &SprClient<SolanaRpc> {
        &self.client
    }
}
