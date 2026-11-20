//! `register`: adds an owner to the user tree. The proof shows that the leaf holds the owner's key
//! and the nullifier key of the owner's own derivation signature, so no page can register an owner
//! under a nullifier key that the owner's wallet does not give. Anyone can pay for it, and the leaf
//! hides the owner.
//!
//! The proof's one public input is the leaf, so anyone can send a landed proof again. The
//! registration at the leaf's address makes the second call fail.

use anchor_lang::prelude::*;
use sdp_intents_bunker_proof::verify_registration;

use crate::error::PrivateEarnError;
use crate::state::{FreshLeaf, RegistrationV1, Users, REGISTRATION_SEED, USERS_SEED};

#[derive(Accounts)]
// Anchor's exit hook binds the argument and does not read it. The underscore keeps that from a
// warning.
#[instruction(_args: RegisterArgs<'_>)]
pub struct Register {
    #[account(mut)]
    pub payer: Signer,
    #[account(mut, seeds = [USERS_SEED], bump)]
    pub users: Users,
    #[account(init, payer = payer, seeds = [REGISTRATION_SEED, _args.leaf.as_ref()], bump)]
    pub registration: Account<RegistrationV1>,
    pub system_program: Program<System>,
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

        let accounts = &mut ctx.accounts;
        accounts.registration.leaf = args.leaf;
        accounts.registration.root = accounts.users.insert(FreshLeaf::of(&accounts.registration))?;

        Ok(())
    }
}
