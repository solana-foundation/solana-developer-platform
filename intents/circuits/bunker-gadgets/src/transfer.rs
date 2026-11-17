//! A transfer to another owner, named in the text through masked values (`DESIGN.md`, 4.17). The
//! program renders the text's first 88 bytes as [`TEMPLATE`], with `*` for each private value. The
//! owner signs the same bytes with the values: the amount in base units, as decimal, and the mint, as
//! base58, each right-aligned with spaces. The circuit renders both from the recipient's note, so
//! the signed text names what the note holds, and the public text holds the mask.
//!
//! The base58 digits are private inputs. Two checks bind them to the mint's bytes: the two numbers
//! are equal modulo the field's prime and modulo 2^64. Both numbers are below 2^258, which is below
//! the product of the two moduli, so the numbers are equal.

use xark::{Field, input, require_eq};

use crate::ed25519::word_of;
use crate::poseidon::hash2;

/// The words of the text that the template fills.
pub const PREFIX_WORDS: usize = 11;
pub const AMOUNT_DIGITS: usize = 20;
pub const MINT_DIGITS: usize = 44;
pub const MINT_BYTES: usize = 32;
/// `send `, the amount, ` base units of `, the mint, and ` to `.
pub const TEMPLATE: &[u8; 88] =
    b"send ******************** base units of ******************************************** to ";
const AMOUNT_AT: usize = 5;
const MINT_AT: usize = 40;
const BASE58: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SPACE: u64 = 0x20;
const ZERO_CHAR: u64 = 0x30;
/// A quotient of the modulo-2^64 check is below 2^13: 44 digits below 58, times terms below 2^64.
const QUOTIENT_BITS: usize = 13;

/// The values that a transfer's text names. A spend that names no transfer passes zeros.
#[input]
pub struct Transfer {
    /// The recipient note's amount in base units: 20 decimal digits, most significant first.
    pub amount_digits: [Field; AMOUNT_DIGITS],
    /// The recipient note's mint.
    pub mint: [Field; MINT_BYTES],
    /// The mint as one 256-bit number: 44 base58 digits, most significant first.
    pub mint_digits: [Field; MINT_DIGITS],
}

/// What a transfer binds: the public text's first words, and the recipient note's asset and
/// amount.
pub struct Masked {
    pub public_words: [Field; PREFIX_WORDS],
    pub asset: Field,
    pub amount: Field,
}

impl Transfer {
    /// `transfer` is 1 when the statement names a recipient. The signed text's first words must then
    /// be the template with the values, and the public text holds the template. With 0, the public
    /// text is the signed text.
    pub fn mask(self, signed: [Field; PREFIX_WORDS], transfer: Field) -> Masked {
        let amount = number(self.amount_digits);
        let amount_chars = amount_chars(self.amount_digits);
        let mint_chars = mint_chars(self.mint, self.mint_digits);

        let mut rendered = [Field::from(0u8); 88];
        let mut i = 0usize;
        while i < 88 {
            rendered[i] = Field::from(u64::from(TEMPLATE[i]));
            if i >= AMOUNT_AT && i < AMOUNT_AT + AMOUNT_DIGITS {
                rendered[i] = amount_chars[i - AMOUNT_AT];
            }
            if i >= MINT_AT && i < MINT_AT + MINT_DIGITS {
                rendered[i] = mint_chars[i - MINT_AT];
            }
            i += 1;
        }

        let one = Field::from(1u8);
        let mut public_words = [Field::from(0u8); PREFIX_WORDS];
        let mut word = 0usize;
        while word < PREFIX_WORDS {
            let filled = word_of(rendered, 8 * word);
            let masked = Field::from(u64::from_be_bytes(template_word(word)));
            require_eq(transfer * (signed[word] - filled), Field::from(0u8));
            public_words[word] = transfer * masked + (one - transfer) * signed[word];
            word += 1;
        }

        Masked { public_words, asset: asset(self.mint), amount }
    }
}

/// The amount's digits as a number, each digit checked to be 0 to 9.
fn number(digits: [Field; AMOUNT_DIGITS]) -> Field {
    let mut value = Field::from(0u8);
    let mut i = 0usize;
    while i < AMOUNT_DIGITS {
        one_of::<10>(digits[i]);
        value = value * Field::from(10u8) + digits[i];
        i += 1;
    }

    value
}

/// The amount as decimal, right-aligned with spaces. The last digit always shows.
fn amount_chars(digits: [Field; AMOUNT_DIGITS]) -> [Field; AMOUNT_DIGITS] {
    let one = Field::from(1u8);
    let mut chars = [Field::from(0u8); AMOUNT_DIGITS];
    let mut started = Field::from(0u8);
    let mut i = 0usize;
    while i < AMOUNT_DIGITS {
        let nonzero = one - Field::from(digits[i] == Field::from(0u8));
        started = started + nonzero - started * nonzero;
        let shown = if i == AMOUNT_DIGITS - 1 { one } else { started };
        chars[i] = Field::from(SPACE) + shown * (Field::from(ZERO_CHAR - SPACE) + digits[i]);
        i += 1;
    }

    chars
}

/// The mint as base58, right-aligned with spaces: a `1` for each leading zero byte, then the
/// digits of the number from its first nonzero digit.
fn mint_chars(mint: [Field; MINT_BYTES], digits: [Field; MINT_DIGITS]) -> [Field; MINT_DIGITS] {
    bind_digits(mint, digits);

    let one = Field::from(1u8);
    let mut leading_zero_bytes = Field::from(0u8);
    let mut still_zero = one;
    let mut k = 0usize;
    while k < MINT_BYTES {
        still_zero = still_zero * Field::from(mint[k] == Field::from(0u8));
        leading_zero_bytes = leading_zero_bytes + still_zero;
        k += 1;
    }

    let mut started = [Field::from(0u8); MINT_DIGITS];
    let mut leading_zero_digits = Field::from(0u8);
    let mut seen = Field::from(0u8);
    let mut i = 0usize;
    while i < MINT_DIGITS {
        let nonzero = one - Field::from(digits[i] == Field::from(0u8));
        seen = seen + nonzero - seen * nonzero;
        started[i] = seen;
        leading_zero_digits = leading_zero_digits + one - seen;
        i += 1;
    }

    let mut chars = [Field::from(0u8); MINT_DIGITS];
    let mut i = 0usize;
    while i < MINT_DIGITS {
        let ones = Field::from((Field::from(i as u64) + leading_zero_bytes).ge::<7>(leading_zero_digits));
        let shown = started[i] + ones - started[i] * ones;
        chars[i] = Field::from(SPACE) + shown * (base58_char(digits[i]) - Field::from(SPACE));
        i += 1;
    }

    chars
}

/// Fails unless the digits are the mint's bytes as one number, each digit 0 to 57 and each byte
/// 0 to 255.
fn bind_digits(mint: [Field; MINT_BYTES], digits: [Field; MINT_DIGITS]) {
    let mut from_bytes = Field::from(0u8);
    let mut low_bytes = Field::from(0u8);
    let mut k = 0usize;
    while k < MINT_BYTES {
        let _ = mint[k].to_bits::<8>();
        from_bytes = from_bytes * Field::from(256u16) + mint[k];
        if k >= MINT_BYTES - 8 {
            low_bytes = low_bytes * Field::from(256u16) + mint[k];
        }
        k += 1;
    }

    let mut from_digits = Field::from(0u8);
    let mut low_terms = Field::from(0u8);
    let mut i = 0usize;
    while i < MINT_DIGITS {
        from_digits = from_digits * Field::from(58u8) + digits[i];
        low_terms = low_terms + digits[i] * Field::from(power_mod_2_64(MINT_DIGITS - 1 - i));
        i += 1;
    }

    require_eq(from_digits, from_bytes);

    let two_64 = Field::from_u128(1u128 << 64);
    let [quotient, remainder] = Field::hint_div_rem(low_terms - low_bytes, two_64);
    let _ = quotient.to_bits::<QUOTIENT_BITS>();
    require_eq(remainder, Field::from(0u8));
    require_eq(low_terms - low_bytes, quotient * two_64);
}

/// The base58 character of a digit, which must be 0 to 57.
fn base58_char(digit: Field) -> Field {
    let mut matched = Field::from(0u8);
    let mut char = Field::from(0u8);
    let mut k = 0usize;
    while k < 58 {
        let is = Field::from(digit == Field::from(k as u64));
        matched = matched + is;
        char = char + is * Field::from(u64::from(BASE58[k]));
        k += 1;
    }
    require_eq(matched, Field::from(1u8));

    char
}

/// Fails unless `digit` is one of 0 to `N - 1`.
fn one_of<const N: usize>(digit: Field) {
    let mut matched = Field::from(0u8);
    let mut k = 0usize;
    while k < N {
        matched = matched + Field::from(digit == Field::from(k as u64));
        k += 1;
    }
    require_eq(matched, Field::from(1u8));
}

/// The pool's asset of a mint: the first 31 bytes and the last byte as two elements, hashed.
fn asset(mint: [Field; MINT_BYTES]) -> Field {
    let mut high = Field::from(0u8);
    let mut k = 0usize;
    while k < MINT_BYTES - 1 {
        high = high * Field::from(256u16) + mint[k];
        k += 1;
    }

    hash2([high, mint[MINT_BYTES - 1]])
}

/// 58^`exponent` modulo 2^64.
const fn power_mod_2_64(exponent: usize) -> u64 {
    let mut value = 1u64;
    let mut i = 0usize;
    while i < exponent {
        value = value.wrapping_mul(58);
        i += 1;
    }

    value
}

const fn template_word(word: usize) -> [u8; 8] {
    let mut bytes = [0u8; 8];
    let mut k = 0usize;
    while k < 8 {
        bytes[k] = TEMPLATE[8 * word + k];
        k += 1;
    }

    bytes
}
