//! `register`: adds an owner to the user tree. The proof shows that the leaf holds the owner's key
//! and the nullifier key of the owner's own derivation signature, so no page can register an owner
//! under a nullifier key that the owner's wallet does not give. Anyone can pay for it, and the leaf
//! hides the owner.

use anchor_lang::prelude::*;
use sdp_intents_bunker_proof::verify_registration;

use crate::error::PrivateEarnError;
use crate::state::{UsersV1, USERS_SEED};

#[derive(Accounts)]
pub struct Register {
    #[account(mut, seeds = [USERS_SEED], bump)]
    pub users: Account<UsersV1>,
}

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct RegisterArgs<'a> {
    pub leaf: [u8; 32],
    /// The registration's proof of `leaf`.
    pub proof: &'a [u8],
}

impl Register {
    pub fn handler(ctx: &mut Context<Self>, args: &RegisterArgs<'_>) -> Result<()> {
        let proof: &[u8; 256] = args.proof.try_into().map_err(|_| PrivateEarnError::BadData)?;
        verify_registration(&args.leaf, proof).map_err(|_| PrivateEarnError::ProofRefused)?;

        ctx.accounts.users.insert(args.leaf)
    }
}
