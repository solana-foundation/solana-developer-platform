//! A private spend's proof, and what the program checks it against.

use anchor_lang::prelude::*;
use sdp_intents_bunker_proof::{identity, recovery_hash, verify_spend, SpendStatement, RECOVERY_FIELDS};

use crate::error::PrivateEarnError;
use crate::pool::SpendFacts;
use crate::state::RegistrationV1;

const PROOF_LEN: usize = 256;

/// No transfer: every note of the spend is the owner's.
pub(crate) const NO_RECIPIENT: [u8; 32] = [0; 32];

/// The `private` argument of a private spend: the proof, the user tree's root that it holds for,
/// then the outputs' recovery records. The records are in the instruction, so the owner finds each
/// output again from the chain alone.
pub(crate) struct PrivateProof<'a> {
    proof: &'a [u8; PROOF_LEN],
    users_root: &'a [u8; 32],
    records: &'a [[u8; 32]; RECOVERY_FIELDS],
}

impl<'a> PrivateProof<'a> {
    pub(crate) fn read(bytes: &'a [u8]) -> Result<Self> {
        let (proof, rest) = bytes.split_first_chunk::<PROOF_LEN>().ok_or(PrivateEarnError::BadData)?;
        let (users_root, rest) = rest.split_first_chunk::<32>().ok_or(PrivateEarnError::BadData)?;
        let (records, []) = rest.as_chunks::<32>() else { return Err(PrivateEarnError::BadData.into()) };
        let records = records.try_into().map_err(|_| PrivateEarnError::BadData)?;

        Ok(Self { proof, users_root, records })
    }

    /// Fails unless a registered owner signed `text` and owns every note of the spend, with
    /// `owner` the shared PDA, and `registration` the one that keeps the proof's user tree root.
    /// A transfer's one output to `recipient_owner_hash` is the exception, and zero names no
    /// transfer.
    pub(crate) fn check(
        &self,
        text: &[u8],
        facts: &SpendFacts,
        registration: &Account<RegistrationV1>,
        owner: &Address,
        recipient_owner_hash: &[u8; 32],
    ) -> Result<()> {
        require!(registration.root == *self.users_root, PrivateEarnError::UnknownRoot);

        let refused = |_| PrivateEarnError::ProofRefused;
        let identity = identity(owner.as_array()).map_err(refused)?;
        let recovery_hash = recovery_hash(self.records).map_err(refused)?;
        let statement = SpendStatement {
            text,
            private_tx_hash: &facts.private_tx_hash,
            users_root: self.users_root,
            identity: &identity,
            recovery_hash: &recovery_hash,
            recipient_owner_hash,
        };

        verify_spend(&statement, self.proof).map_err(|_| PrivateEarnError::ProofRefused.into())
    }
}
