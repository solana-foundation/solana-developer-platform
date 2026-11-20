//! A bunker owner's registration and private spends, checked onchain without the owner's key
//! (`DESIGN.md`, 4.17). The circuits are in `circuits/`:
//!
//! - `bunker-register` proves that a user tree leaf holds the owner's key and the nullifier key of
//!   the owner's own derivation signature.
//! - `bunker-spend-small` and `bunker-spend-large` prove that a registered owner signed a text, and
//!   owns every note that one spend consumes and creates, but a transfer's output to the recipient
//!   that the statement names.
//!
//! A program renders the text itself and recomputes its commitment with the `sol_poseidon` syscall,
//! so a proof can be for no other text. The text is padded with spaces to [`SMALL_TEXT`] bytes, or
//! to [`LARGE_TEXT`] when it is longer. The commitment packs each 24 bytes, after 8 zero bytes, into
//! a big-endian field element, and folds 12 elements, then the result and up to 11 more.

#![no_std]

use solana_poseidon::{hashv, Endianness, Parameters};

pub const SMALL_TEXT: usize = 552;
/// A spend's recovery records: the asset, the amount, and the blinding of each of 4 output slots.
pub const RECOVERY_FIELDS: usize = 12;
pub const LARGE_TEXT: usize = 1_224;
const ELEMENT_TEXT: usize = 24;
const LARGE_ELEMENTS: usize = LARGE_TEXT / ELEMENT_TEXT;
const FIRST_FOLD: usize = 12;
const NEXT_FOLD: usize = 11;
/// The tag of a Solana owner's identity, as the pool hashes one.
const SOLANA_OWNER_TAG: u8 = 0x53;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProofError {
    /// The text is longer than the large circuit signs.
    TextTooLong,
    /// The syscall refused a hash.
    Hash,
    /// The proof does not hold for this statement.
    Refused,
}

/// What a private spend's proof is for. Each hash is big-endian, as the pool and `sol_poseidon`
/// write it. `recipient_owner_hash` is the owner hash of a transfer's recipient ([`owner_hash`]),
/// or zero when the text names no transfer.
pub struct SpendStatement<'a> {
    pub text: &'a [u8],
    pub private_tx_hash: &'a [u8; 32],
    pub users_root: &'a [u8; 32],
    pub identity: &'a [u8; 32],
    pub recovery_hash: &'a [u8; 32],
    pub recipient_owner_hash: &'a [u8; 32],
}

/// Verifies that a registered owner signed `statement.text`, and owns every note of the spend.
pub fn verify_spend(statement: &SpendStatement<'_>, proof: &[u8; 256]) -> Result<(), ProofError> {
    let text_commitment = text_commitment(statement.text)?;
    let fields = [
        text_commitment,
        little_endian(statement.private_tx_hash),
        little_endian(statement.users_root),
        little_endian(statement.identity),
        little_endian(statement.recovery_hash),
        little_endian(statement.recipient_owner_hash),
    ];

    let holds = match statement.text.len() <= SMALL_TEXT {
        true => bunker_spend_small_verifier::verify(&bunker_spend_small_verifier::Proof::from_le_bytes(proof), fields),
        false => bunker_spend_large_verifier::verify(&bunker_spend_large_verifier::Proof::from_le_bytes(proof), fields),
    };

    holds.then_some(()).ok_or(ProofError::Refused)
}

/// Verifies that `leaf`, big-endian, holds an owner's key and the nullifier key of its own
/// derivation signature.
pub fn verify_registration(leaf: &[u8; 32], proof: &[u8; 256]) -> Result<(), ProofError> {
    let proof = bunker_register_verifier::Proof::from_le_bytes(proof);

    bunker_register_verifier::verify(&proof, [little_endian(leaf)]).then_some(()).ok_or(ProofError::Refused)
}

/// The size of a text of `len` bytes after its padding: the size of the circuit that signs it.
pub fn padded_size(len: usize) -> Result<usize, ProofError> {
    match len {
        len if len <= SMALL_TEXT => Ok(SMALL_TEXT),
        len if len <= LARGE_TEXT => Ok(LARGE_TEXT),
        _ => Err(ProofError::TextTooLong),
    }
}

/// A text padded with spaces to the size of the circuit that signs it, which is what the owner's
/// wallet signs. [`PaddedText::of`] is its one constructor.
pub struct PaddedText {
    bytes: [u8; LARGE_TEXT],
    size: usize,
}

impl PaddedText {
    pub fn of(text: &[u8]) -> Result<Self, ProofError> {
        let size = padded_size(text.len())?;
        let mut bytes = [b' '; LARGE_TEXT];
        bytes.get_mut(..text.len()).ok_or(ProofError::TextTooLong)?.copy_from_slice(text);

        Ok(Self { bytes, size })
    }

    pub fn as_bytes(&self) -> &[u8] {
        self.bytes.get(..self.size).unwrap_or_default()
    }
}

/// The circuit's public text commitment of `text`, little-endian as a Groth16 verifier takes it.
pub fn text_commitment(text: &[u8]) -> Result<[u8; 32], ProofError> {
    let padded = PaddedText::of(text)?;

    let mut elements = [[0u8; 32]; LARGE_ELEMENTS];
    let count = padded.size / ELEMENT_TEXT;
    for (element, chunk) in elements.iter_mut().zip(padded.bytes.as_chunks::<ELEMENT_TEXT>().0).take(count) {
        let (_, text_part) = element.split_at_mut(32 - ELEMENT_TEXT);
        text_part.copy_from_slice(chunk);
    }

    let (first, rest) = elements.get(..count).ok_or(ProofError::TextTooLong)?.split_at(FIRST_FOLD);
    let mut commitment = poseidon(first.iter().map(|element| element.as_slice()))?;
    for chunk in rest.chunks(NEXT_FOLD) {
        let previous = commitment;
        commitment =
            poseidon(core::iter::once(previous.as_slice()).chain(chunk.iter().map(|element| element.as_slice())))?;
    }

    Ok(little_endian(&commitment))
}

/// The pool's identity of a Solana owner's key: the key, tagged, as two field elements of 31 and
/// 2 bytes, hashed.
pub fn identity(owner: &[u8; 32]) -> Result<[u8; 32], ProofError> {
    let mut high = [0u8; 32];
    let mut low = [0u8; 32];
    let (key_high, key_low) = owner.split_at(30);
    let (_, high_part) = high.split_at_mut(1);
    let (tag, key_part) = high_part.split_at_mut(1);
    tag.copy_from_slice(&[SOLANA_OWNER_TAG]);
    key_part.copy_from_slice(key_high);
    let (_, low_part) = low.split_at_mut(30);
    low_part.copy_from_slice(key_low);

    poseidon([high.as_slice(), low.as_slice()].into_iter())
}

/// The pool's owner hash of a Solana key with a nullifier key: their identity and the nullifier key,
/// hashed.
pub fn owner_hash(owner: &[u8; 32], nullifier_pubkey: &[u8; 32]) -> Result<[u8; 32], ProofError> {
    let identity = identity(owner)?;

    poseidon([identity.as_slice(), nullifier_pubkey.as_slice()].into_iter())
}

/// A node of the user tree: circom's Poseidon of its two children, big-endian.
pub fn tree_node(left: &[u8; 32], right: &[u8; 32]) -> Result<[u8; 32], ProofError> {
    poseidon([left.as_slice(), right.as_slice()].into_iter())
}

/// The hash of a spend's recovery records: three big-endian field elements for each of the
/// circuit's four output slots, zero for an unused slot.
pub fn recovery_hash(records: &[[u8; 32]; RECOVERY_FIELDS]) -> Result<[u8; 32], ProofError> {
    poseidon(records.iter().map(|record| record.as_slice()))
}

/// circom's Poseidon of up to 12 big-endian field elements, through the syscall.
fn poseidon<'a>(inputs: impl Iterator<Item = &'a [u8]>) -> Result<[u8; 32], ProofError> {
    let mut slices: [&[u8]; FIRST_FOLD] = [&[]; FIRST_FOLD];
    let mut count = 0usize;
    for (slot, input) in slices.iter_mut().zip(inputs) {
        *slot = input;
        count = count.saturating_add(1);
    }
    let inputs = slices.get(..count).ok_or(ProofError::Hash)?;

    Ok(hashv(Parameters::Bn254X5, Endianness::BigEndian, inputs).map_err(|_| ProofError::Hash)?.to_bytes())
}

fn little_endian(big_endian: &[u8; 32]) -> [u8; 32] {
    let mut bytes = *big_endian;
    bytes.reverse();

    bytes
}

#[cfg(test)]
mod tests;
