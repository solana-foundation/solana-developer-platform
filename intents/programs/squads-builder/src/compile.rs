//! Squads' compact message of a proposal's instructions (`sdp_intents_engine::squads_message`).

use alloc::vec::Vec;

use sdp_intents_engine::{squads_message, MessageInstruction, SquadsMessageError};
use sdp_intents_spec::{AccountRole, Address};

use crate::refusal::Refusal;

/// One instruction that the engine built, held whole for the compile.
pub struct BuiltInstruction {
    pub(crate) program: Address,
    pub(crate) accounts: Vec<(Address, AccountRole)>,
    pub(crate) data: Vec<u8>,
}

impl MessageInstruction for BuiltInstruction {
    fn program(&self) -> Address {
        self.program
    }

    fn account_count(&self) -> usize {
        self.accounts.len()
    }

    fn account(&self, index: usize) -> Option<(Address, AccountRole)> {
        self.accounts.get(index).copied()
    }

    fn data(&self) -> &[u8] {
        &self.data
    }
}

/// The compact message of `instructions`. Every signer must be `vault`, the only account that the
/// multisig signs for.
pub fn compile(instructions: &[BuiltInstruction], vault: &Address) -> Result<Vec<u8>, Refusal> {
    match squads_message(instructions, vault) {
        Ok(message) => Ok(message.bytes),
        Err(SquadsMessageError::NotVaultSigner) => Err(Refusal::NotVaultSigner),
        Err(_) => Err(Refusal::TooLarge),
    }
}
