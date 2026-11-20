//! The text that the owner signs: the SHA-512 message after R and A, and the commitment that a
//! program recomputes with `sol_poseidon`. The commitment packs each 3 words, 24 bytes, into a field
//! element, and folds the elements with circom's Poseidon: 12 at first, then the result and up to
//! 11 more, as many times as the text needs.

use xark::Field;

use crate::poseidon::{hash7, hash12};

/// The text, then SHA-512's padding: 0x80, zeros, and the length in bits of R, A, and the text.
pub fn message<const TEXT: usize, const WORDS: usize>(text: [Field; TEXT]) -> [Field; WORDS] {
    let mut message = [Field::from(0u8); WORDS];
    let mut i = 0usize;
    while i < TEXT {
        message[i] = text[i];
        i += 1;
    }
    message[TEXT] = Field::from(1u64 << 63);
    message[WORDS - 1] = Field::from(((8 + TEXT as u64) * 8) * 8);

    message
}

/// Each 3 words of the text as one 24-byte field element.
pub fn elements<const TEXT: usize, const ELEMENTS: usize>(text: [Field; TEXT]) -> [Field; ELEMENTS] {
    let word = Field::from(1u128 << 64);
    let mut elements = [Field::from(0u8); ELEMENTS];
    let mut i = 0usize;
    while i < ELEMENTS {
        elements[i] = text[3 * i] * word * word + text[3 * i + 1] * word + text[3 * i + 2];
        i += 1;
    }

    elements
}

/// The first `PREFIX` words of the text.
pub fn prefix<const TEXT: usize, const PREFIX: usize>(text: [Field; TEXT]) -> [Field; PREFIX] {
    let mut prefix = [Field::from(0u8); PREFIX];
    let mut i = 0usize;
    while i < PREFIX {
        prefix[i] = text[i];
        i += 1;
    }

    prefix
}

/// The text with its first words replaced by `prefix`.
pub fn with_prefix<const TEXT: usize, const PREFIX: usize>(
    text: [Field; TEXT],
    prefix: [Field; PREFIX],
) -> [Field; TEXT] {
    let mut replaced = text;
    let mut i = 0usize;
    while i < PREFIX {
        replaced[i] = prefix[i];
        i += 1;
    }

    replaced
}

/// The commitment of 23 elements, 552 bytes: 12, then the result and 11.
pub fn commit23(elements: [Field; 23]) -> Field {
    let first = hash12(slice::<23, 12>(elements, 0, Field::from(0u8), false));

    hash12(slice::<23, 12>(elements, 12, first, true))
}

/// The commitment of 51 elements, 1,224 bytes: 12, then three times the result and 11, then the
/// result and the last 6.
pub fn commit51(elements: [Field; 51]) -> Field {
    let mut commitment = hash12(slice::<51, 12>(elements, 0, Field::from(0u8), false));
    let mut chunk = 0usize;
    while chunk < 3 {
        commitment = hash12(slice::<51, 12>(elements, 12 + 11 * chunk, commitment, true));
        chunk += 1;
    }

    hash7(slice::<51, 7>(elements, 45, commitment, true))
}

/// The commitment of a text's elements, for each size that a spend circuit signs. Each `commitment`
/// is inlined, as `crate::spend::SignedSpend::require` is.
pub trait Commitment {
    fn commitment(self) -> Field;
}

impl Commitment for [Field; 23] {
    #[inline(always)]
    fn commitment(self) -> Field {
        commit23(self)
    }
}

impl Commitment for [Field; 51] {
    #[inline(always)]
    fn commitment(self) -> Field {
        commit51(self)
    }
}

/// `N` hash inputs from `elements[from..]`, after `previous` when `chained`.
fn slice<const ELEMENTS: usize, const N: usize>(
    elements: [Field; ELEMENTS],
    from: usize,
    previous: Field,
    chained: bool,
) -> [Field; N] {
    let mut inputs = [Field::from(0u8); N];
    let skip = if chained { 1 } else { 0 };
    if chained {
        inputs[0] = previous;
    }
    let mut i = skip;
    while i < N {
        inputs[i] = elements[from + i - skip];
        i += 1;
    }

    inputs
}
