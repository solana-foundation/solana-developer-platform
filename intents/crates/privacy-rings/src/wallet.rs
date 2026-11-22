use solana_address::Address;
use solana_keypair::Keypair;
use solana_signer::Signer as _;
use spr_keypair::{ShieldedKeypair, SigningKey};

use crate::{error::error, ShieldedError};
/// A wallet's Solana key and the shielded keys that derive from the same seed.
pub struct ShieldedWallet {
    pub(crate) funding: Keypair,
    pub(crate) keypair: ShieldedKeypair,
}

impl ShieldedWallet {
    /// The Solana key and the shielded keys of one Ed25519 seed. Privacy Rings requires both from the same
    /// seed for an Ed25519 wallet.
    pub fn from_seed(seed: &[u8; 32]) -> Result<Self, ShieldedError> {
        let keypair = ShieldedKeypair::from_keypair(SigningKey::from_ed25519_bytes(seed))
            .map_err(|cause| error("shielded keys")(&cause))?;

        Ok(Self { funding: Keypair::new_from_array(*seed), keypair })
    }

    pub fn address(&self) -> Address {
        self.funding.pubkey()
    }

    pub fn funding(&self) -> &Keypair {
        &self.funding
    }
}
