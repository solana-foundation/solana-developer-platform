//! The Squads v4 instructions that SDP sends: a multisig, a vault transaction and its proposal, a
//! vote, and an execution. `apply --squads` publishes definitions through them, and the tests of
//! `solana.org/squads.v4.approve` set up a multisig with them.
//! Squads is an Anchor program, so each instruction is its Anchor discriminator, then the arguments
//! in borsh. A vault transaction holds its instructions in Squads' compact message
//! (`sdp_intents_engine::squads_message`).

mod addresses;
mod instructions;
mod state;
mod stored;
mod vault;
use sdp_intents_spec::Address;

pub use addresses::{
    ephemeral_signer_address, multisig_address, program_config_address, proposal_address, transaction_address,
    vault_address,
};
pub use instructions::{approve, create_multisig, Member};
pub use state::{transaction_index, treasury};
pub use stored::{stored_intent, stored_tables, NoStoredIntent};
pub use vault::{execute, VaultTransaction};

/// `SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf`.
pub const SQUADS_PROGRAM: Address = Address([
    6, 129, 196, 206, 71, 226, 35, 104, 184, 177, 85, 94, 200, 135, 175, 9, 46, 252, 126, 251, 182, 108, 163, 245, 47,
    191, 104, 212, 172, 156, 183, 168,
]);
/// `Fyd2Z6C4cPo2MehvavrEVwfn5tAEmRHrbvv7mc8LmoWC`, the builder of the Squads implementations, whose
/// `verify_intent_v1` a proposal stores.
pub const SQUADS_BUILDER_PROGRAM: Address = Address([
    222, 132, 224, 189, 63, 51, 220, 234, 71, 219, 223, 146, 76, 165, 68, 11, 238, 58, 14, 178, 41, 83, 246, 6, 251,
    166, 212, 64, 155, 89, 150, 69,
]);
const SYSTEM_PROGRAM: Address = Address([0; 32]);
/// A member who can initiate, vote, and execute.
pub const ALL_PERMISSIONS: u8 = 0b111;
/// A member who can only vote.
pub const VOTE: u8 = 0b010;
/// A member who can only execute.
pub const EXECUTE: u8 = 0b100;
/// A member who can only propose.
pub const INITIATE: u8 = 0b001;
/// The multisig account holds its last transaction index after the discriminator, the create key,
/// the config authority, the threshold, and the time lock.
const TRANSACTION_INDEX_OFFSET: usize = 8 + 32 + 32 + 2 + 4;
/// The program config holds its treasury after the discriminator, the authority, and the fee.
const TREASURY_OFFSET: usize = 8 + 32 + 8;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_constants_are_squads_and_its_builder() {
        assert_eq!(bs58::encode(SQUADS_PROGRAM.0).into_string(), "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf");
        assert_eq!(
            bs58::encode(SQUADS_BUILDER_PROGRAM.0).into_string(),
            "Fyd2Z6C4cPo2MehvavrEVwfn5tAEmRHrbvv7mc8LmoWC"
        );
    }
}
