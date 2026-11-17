//! A bunker owner's private spend (`DESIGN.md`, 4.17), for a text of up to 1,224 bytes. The proof
//! shows that the owner's Ed25519 key signed the text, that the key is a registered owner, and that
//! every note that the spend consumes or creates is that owner's, but the one output of a transfer
//! that the text names. The key, the signature, the text, and the notes stay private. SHA-512 of
//! R || A || text takes eleven blocks.

use bunker_gadgets::notes::{Holder, Notes, Recipient, leaf};
use bunker_gadgets::statement::{Keys, Statement};
use bunker_gadgets::transfer::{PREFIX_WORDS, Transfer};
use bunker_gadgets::{ed25519, text, tree};
use xark::{Field, Private, Public, circuit, require_eq};
use xark_ed25519::{PointL, Signature};

#[cfg(test)]
mod tests;

/// The text as SHA-512 reads it: big-endian 64-bit words, padded with spaces.
pub const TEXT_WORDS: usize = 153;
const MESSAGE_WORDS: usize = 168;
const ELEMENTS: usize = 51;

#[circuit]
pub fn bunker_spend_large(
    owner: Private<PointL>,
    signature: Private<Signature>,
    text: Private<[Field; TEXT_WORDS]>,
    keys: Private<Keys>,
    notes: Private<Notes>,
    transfer: Private<Transfer>,
    statement: Public<Statement>,
) {
    let message = text::message::<TEXT_WORDS, MESSAGE_WORDS>(text);
    let owner_words = ed25519::verify::<MESSAGE_WORDS>(owner, signature, message);

    let named = Field::from(1u8) - Field::from(statement.recipient_owner_hash == Field::from(0u8));
    let masked = transfer.mask(text::prefix::<TEXT_WORDS, PREFIX_WORDS>(text), named);
    let public_text = text::with_prefix(text, masked.public_words);
    require_eq(text::commit51(text::elements::<TEXT_WORDS, ELEMENTS>(public_text)), statement.text_commitment);

    let holder = Holder::new(owner_words, keys.secret, statement.identity);
    let registered = tree::root(leaf(owner_words, holder.nullifier_pk), keys.siblings, keys.index_bits);
    require_eq(registered, statement.users_root);

    let recipient = Recipient {
        owner_hash: statement.recipient_owner_hash,
        transfer: named,
        asset: masked.asset,
        amount: masked.amount,
    };
    let bound = notes.bind(holder, recipient);
    require_eq(bound.private_tx_hash, statement.private_tx_hash);
    require_eq(bound.recovery_hash, statement.recovery_hash);
}
