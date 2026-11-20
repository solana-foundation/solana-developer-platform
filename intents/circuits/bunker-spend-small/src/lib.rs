//! A bunker owner's private spend (`DESIGN.md`, 4.17), for a text of up to 552 bytes
//! (`bunker_gadgets::spend`). The key, the signature, the text, and the notes stay private. SHA-512
//! of R || A || text takes five blocks.

use bunker_gadgets::notes::Notes;
use bunker_gadgets::spend::SignedSpend;
use bunker_gadgets::statement::{Keys, Statement};
use bunker_gadgets::transfer::Transfer;
use xark::{Field, Private, Public, circuit};
use xark_ed25519::{PointL, Signature};

#[cfg(test)]
mod tests;

/// The text as SHA-512 reads it: big-endian 64-bit words, padded with spaces.
pub const TEXT_WORDS: usize = 69;
const MESSAGE_WORDS: usize = 72;
const ELEMENTS: usize = 23;

#[circuit]
pub fn bunker_spend_small(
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
