use std::collections::HashMap;
use std::sync::Mutex;

use sdp_intents_client::Client;
use sdp_intents_planner::ShieldedSpend;
use sdp_intents_privacy_rings::Endpoints;

use crate::Keys;
pub struct Wallet {
    pub keys: Keys,
    pub client: Client,
    pub ring: Option<Endpoints>,
    /// The intents service's prover route, for a build that proves on the service.
    pub service_prover: String,
    /// Each spend that the wallet built and has not signed yet, by the fingerprint of its whole pool
    /// instruction: program, accounts, and data.
    pub(crate) built: Mutex<HashMap<Vec<u8>, ShieldedSpend>>,
    /// The SPL mints that the ring takes, whose private balances `/ring` reads.
    pub(crate) assets: Mutex<Vec<solana_address::Address>>,
}

impl Wallet {
    pub fn new(keys: Keys, client: Client, ring: Option<Endpoints>, service_prover: String) -> Self {
        Self { keys, client, ring, service_prover, built: Mutex::new(HashMap::new()), assets: Mutex::new(Vec::new()) }
    }
}

/// The program, then each account with its role, then the data. Two instructions with the same
/// data and other accounts differ, such as a deposit from another key.
pub(crate) fn fingerprint(instruction: &sdp_intents_planner::Instruction) -> Vec<u8> {
    let accounts = instruction.accounts.iter().flat_map(|meta| meta.address.0.into_iter().chain([u8::from(meta.role)]));

    instruction.program.0.into_iter().chain(accounts).chain(instruction.data.iter().copied()).collect()
}
