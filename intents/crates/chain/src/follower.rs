use std::sync::Arc;

use solana_account_decoder_client_types::UiAccountEncoding;
use solana_commitment_config::CommitmentConfig;
use solana_rpc_client_api::config::{RpcAccountInfoConfig, RpcProgramAccountsConfig};
use solana_rpc_client_api::filter::{Memcmp, RpcFilterType};

use sdp_intents_client::rpc;
use sdp_intents_planner::Account;
use sdp_intents_spec::Address;

use crate::calls::RpcMethod;
use crate::follows::Admission;
use crate::subscriptions::Command;

use crate::simulator;
use crate::{Admitted, CachedRpc, ChainError, Follower, Freshness, ProgramAccount};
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
