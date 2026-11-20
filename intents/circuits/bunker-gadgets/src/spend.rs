//! A bunker owner's private spend, for a text of any size that a spend circuit signs. The proof
//! shows that the owner's Ed25519 key signed the text, that the key is a registered owner, and that
//! every note that the spend consumes or creates is that owner's, but the one output of a transfer
//! that the text names.

use xark::{Field, require_eq};
use xark_ed25519::{PointL, Signature};

use crate::notes::{Holder, Notes, Recipient, leaf};
use crate::statement::{Keys, Statement};
use crate::text::{self, Commitment};
use crate::transfer::{PREFIX_WORDS, Transfer};
use crate::{ed25519, tree};

/// The private inputs of a spend circuit. `text` is the signed text as SHA-512 reads it:
/// big-endian 64-bit words, padded with spaces.
pub struct SignedSpend<const TEXT_WORDS: usize> {
    pub owner: PointL,
    pub signature: Signature,
    pub text: [Field; TEXT_WORDS],
    pub keys: Keys,
    pub notes: Notes,
    pub transfer: Transfer,
}

impl<const TEXT_WORDS: usize> SignedSpend<TEXT_WORDS> {
    /// Requires that the spend holds for `statement`. `MESSAGE_WORDS` are the SHA-512 blocks after
    /// R and A, and `ELEMENTS` the text's elements in its commitment. It is inlined, so each circuit
    /// compiles to the constraints that its committed verifier's key holds.
    #[inline(always)]
    pub fn require<const MESSAGE_WORDS: usize, const ELEMENTS: usize>(self, statement: Statement)
    where
        [Field; ELEMENTS]: Commitment,
    {
        let message = text::message::<TEXT_WORDS, MESSAGE_WORDS>(self.text);
        let owner_words = ed25519::verify::<MESSAGE_WORDS>(self.owner, self.signature, message);

        let named = Field::from(1u8) - Field::from(statement.recipient_owner_hash == Field::from(0u8));
        let masked = self.transfer.mask(text::prefix::<TEXT_WORDS, PREFIX_WORDS>(self.text), named);
        let public_text = text::with_prefix(self.text, masked.public_words);
        require_eq(text::elements::<TEXT_WORDS, ELEMENTS>(public_text).commitment(), statement.text_commitment);

        let holder = Holder::new(owner_words, self.keys.secret, statement.identity);
        let registered = tree::root(leaf(owner_words, holder.nullifier_pk), self.keys.siblings, self.keys.index_bits);
        require_eq(registered, statement.users_root);

        let recipient = Recipient {
            owner_hash: statement.recipient_owner_hash,
            transfer: named,
            asset: masked.asset,
            amount: masked.amount,
        };
        let bound = self.notes.bind(holder, recipient);
        require_eq(bound.private_tx_hash, statement.private_tx_hash);
        require_eq(bound.recovery_hash, statement.recovery_hash);
    }
}
