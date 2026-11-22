use sdp_intents_client::message::solana_address;
use serde_json::{json, Value};
use solana_keypair::Keypair;

use sdp_intents_client::json::base58;
use sdp_intents_privacy_rings::{Shielded, ShieldedWallet};
use sdp_intents_spec::Address;

use crate::error::WalletError;
use crate::Wallet;

/// The local wallets that the ring's registry maps, and why each other one is not mapped.
pub struct Registration {
    pub registered: usize,
    pub failures: Vec<String>,
}

const SOL: solana_address::Address = solana_address::Address::new_from_array([0; 32]);
impl Wallet {
    /// Each key's private balances: its SOL in lamports, and each SPL asset by mint.
    pub fn balances(&self) -> Result<Value, WalletError> {
        let ring = Shielded::connect(&self.endpoints()?);
        let assets =
            self.assets.lock().map_err(|_| WalletError::failed("wallet", "the list of assets is poisoned"))?.clone();
        let listed = self
            .keys
            .named()
            .iter()
            .map(|named| {
                let wallet = ShieldedWallet::from_seed(named.keypair.secret_bytes())?;
                let balances = ring.balances(&wallet, &assets)?;
                let lamports = balances.iter().find(|held| held.asset == SOL).map_or(0, |held| held.amount);
                let tokens: serde_json::Map<String, Value> = balances
                    .iter()
                    .filter(|held| held.asset != SOL)
                    .map(|held| (held.asset.to_string(), Value::from(held.amount.to_string())))
                    .collect();

                Ok(json!({
                    "name": named.name,
                    "address": wallet.address().to_string(),
                    "lamports": lamports,
                    "tokens": tokens,
                }))
            })
            .collect::<Result<Vec<_>, WalletError>>()?;

        Ok(json!({ "wallets": listed }))
    }

    /// A body of `{ "address", "lamports" }`: moves public SOL of a key into a note of its own, and
    /// sends the deposit. A deposit is public.
    pub fn shield(&self, body: &Value) -> Result<Value, WalletError> {
        self.shield_request(crate::requests::parse(body)?)
    }

    pub(crate) fn shield_request(&self, request: crate::requests::ShieldRequest) -> Result<Value, WalletError> {
        let owner = request.address;
        let lamports = request.lamports.get();
        let wallet = self.shielded_wallet(&owner)?;
        let ring = Shielded::connect(&self.endpoints()?);

        ring.register(&wallet)?;
        ring.shield_sol(&wallet, lamports)?;

        Ok(json!({ "lamports": lamports }))
    }

    /// Creates the pool's SPL interface for each mint, paid by the first key. Returns how many.
    pub fn register_assets(&self, mints: &[String]) -> Result<usize, WalletError> {
        let payer = self
            .keys
            .keypairs()
            .first()
            .copied()
            .ok_or_else(|| WalletError::invalid_request("the wallet holds no key"))?;

        let ring = Shielded::connect(&self.endpoints()?);

        mints.iter().try_for_each(|mint| {
            let mint = mint.parse().map_err(|_| WalletError::invalid_request(format!("`{mint}` is not an address")))?;
            self.register_and_remember_asset(&ring, payer, mint)
        })?;

        Ok(mints.len())
    }

    /// A body of `{ "payer", "mint" }`: creates the pool's SPL interface for the mint, so that its
    /// tokens can enter the ring. Setup for the local surfnet, where any signer may.
    pub fn register_asset(&self, body: &Value) -> Result<Value, WalletError> {
        self.asset_request(crate::requests::parse(body)?)
    }

    pub(crate) fn asset_request(&self, request: crate::requests::AssetRequest) -> Result<Value, WalletError> {
        let crate::requests::AssetRequest { payer, mint } = request;
        let keypair = self.keys.keypair_of(&payer).ok_or_else(|| {
            WalletError::refused("unknownKey", format!("the wallet holds no key for {}", base58(&payer)))
        })?;

        self.register_and_remember_asset(&Shielded::connect(&self.endpoints()?), keypair, solana_address(mint))?;

        Ok(json!({ "mint": base58(&mint) }))
    }

    /// Creates the pool's SPL interface for `mint`, and adds the mint to the wallet's assets.
    fn register_and_remember_asset(
        &self,
        ring: &Shielded,
        payer: &Keypair,
        mint: solana_address::Address,
    ) -> Result<(), WalletError> {
        ring.register_asset(payer, mint)?;

        let mut assets =
            self.assets.lock().map_err(|_| WalletError::failed("wallet", "the list of assets is poisoned"))?;

        if !assets.contains(&mint) {
            assets.push(mint);
        }

        Ok(())
    }

    /// Writes each key's registry record when it has none, so that a private transfer can name any
    /// of them as the recipient. A key with no SOL for the rent fails alone.
    pub fn register(&self) -> Result<Registration, WalletError> {
        let ring = Shielded::connect(&self.endpoints()?);
        let failures: Vec<String> = self
            .keys
            .named()
            .iter()
            .filter_map(|named| {
                let registered =
                    ShieldedWallet::from_seed(named.keypair.secret_bytes()).and_then(|wallet| ring.register(&wallet));

                registered.err().map(|error| format!("{}: {error}", named.name))
            })
            .collect();

        Ok(Registration { registered: self.keys.named().len().saturating_sub(failures.len()), failures })
    }

    pub(crate) fn shielded_wallet(&self, owner: &Address) -> Result<ShieldedWallet, WalletError> {
        let seed = self.keys.seed_of(owner).ok_or_else(|| {
            WalletError::refused("unknownKey", format!("the wallet holds no key for {}", base58(owner)))
        })?;

        Ok(ShieldedWallet::from_seed(&seed)?)
    }

    pub(crate) fn endpoints(&self) -> Result<sdp_intents_privacy_rings::Endpoints, WalletError> {
        self.ring.clone().ok_or_else(|| WalletError::refused("noRing", "the wallet started without Privacy Rings"))
    }
}
