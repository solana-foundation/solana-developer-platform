//! `register`: adds an owner to the user tree. The proof shows that the leaf holds the owner's key
//! and the nullifier key of the owner's own derivation signature, so no page can register an owner
//! under a nullifier key that the owner's wallet does not give. Anyone can pay for it, and the leaf
//! hides the owner.

use anchor_lang::prelude::*;
use sdp_intents_bunker_proof::verify_registration;

use crate::error::PrivateEarnError;
use crate::private::users::{UsersV1, USERS_SEED};

#[derive(Accounts)]
pub struct Register {
    #[account(mut, seeds = [USERS_SEED], bump)]
    pub users: Account<UsersV1>,
}

impl Register {
    pub fn register(&mut self, leaf: [u8; 32], proof: &[u8]) -> Result<()> {
        let proof: &[u8; 256] = proof.try_into().map_err(|_| PrivateEarnError::BadData)?;
        verify_registration(&leaf, proof).map_err(|_| PrivateEarnError::ProofRefused)?;

        self.users.insert(leaf)
    }
}
