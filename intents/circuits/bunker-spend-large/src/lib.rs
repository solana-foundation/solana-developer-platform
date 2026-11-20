//! A bunker owner's private spend (`DESIGN.md`, 4.17), for a text of up to 1,224 bytes
//! (`bunker_gadgets::spend`). The key, the signature, the text, and the notes stay private. SHA-512
//! of R || A || text takes eleven blocks.

use bunker_gadgets::notes::Notes;
use bunker_gadgets::spend::SignedSpend;
use bunker_gadgets::statement::{Keys, Statement};
use bunker_gadgets::transfer::Transfer;
use xark::{Field, Private, Public, circuit};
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
    let spend = SignedSpend { owner, signature, text, keys, notes, transfer };
    spend.require::<MESSAGE_WORDS, ELEMENTS>(statement);
}
