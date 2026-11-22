use solana_address::Address;
use spr_client::UnsignedMessage;

/// What the wallet's Solana key signs to send a shielded spend, and the nullifiers of the notes
/// that it consumes. A deposit consumes none.
pub struct PreparedSpend {
    pub message: UnsignedMessage,
    pub nullifiers: Vec<[u8; 32]>,
}

/// The Privacy Rings pool program, which every spend calls.
pub fn pool_program() -> Address {
    spr_interface::pda::shielded_pool_program_id()
}

/// The pool creates one account for each nullifier that a spend consumes, under the tree of the
/// spent note. A forester closes them later, so a missing one proves nothing.
pub fn nullifier_accounts(spend: &PreparedSpend) -> Vec<Address> {
    let keys = spend.message.message.static_account_keys();

    spend
        .nullifiers
        .iter()
        .filter_map(|nullifier| {
            keys.iter()
                .map(|tree| spr_interface::pda::nullifier_pda(tree, nullifier).0)
                .find(|derived| keys.contains(derived))
        })
        .collect()
}

impl PreparedSpend {
    /// The message in its wire form, which the signers sign.
    pub fn message_bytes(&self) -> Vec<u8> {
        self.message.message.serialize()
    }

    pub fn last_valid_block_height(&self) -> u64 {
        self.message.last_valid_block_height
    }
}
