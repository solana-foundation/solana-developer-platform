//! A spend circuit's inputs that are not the signature: the owner's registered keys, and the
//! public statement that a program checks.

use xark::{Field, input};

use crate::tree::DEPTH;

/// The owner's nullifier secret, and the path of the owner's leaf in the user tree.
#[input]
pub struct Keys {
    pub secret: Field,
    pub siblings: [Field; DEPTH],
    pub index_bits: [Field; DEPTH],
}

/// What a program checks: the commitment of the text that it rendered, the spend's
/// `private_tx_hash`, a root of the user tree that it keeps, the shared PDA's identity, the hash
/// of the recovery records that the spend publishes, and the owner hash of a transfer's recipient,
/// or 0 when the text names no transfer.
#[input]
pub struct Statement {
    pub text_commitment: Field,
    pub private_tx_hash: Field,
    pub users_root: Field,
    pub identity: Field,
    pub recovery_hash: Field,
    pub recipient_owner_hash: Field,
}
