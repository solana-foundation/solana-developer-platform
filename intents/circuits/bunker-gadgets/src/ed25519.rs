//! Ed25519 signatures of a whole message in the circuit: SHA-512 of R || A || message, reduced mod
//! L, then Xark's Ed25519 verifier. The caller lays out the message and its SHA-512 padding in
//! 64-bit words, so each circuit fixes its message's length.

use xark::{Field, require_eq};
use xark_ed25519::{PointL, Scalar, Signature};

use crate::sha512::{H0, compress, state_bits};

/// Checks that `owner` signed `message`: the SHA-512 blocks after R and A, padding included, as
/// big-endian 64-bit words. `WORDS` is a whole number of 16-word blocks, less the 8 words of R
/// and A. Returns the owner's key as SHA-512 reads it.
pub fn verify<const WORDS: usize>(owner: PointL, signature: Signature, message: [Field; WORDS]) -> [Field; 4] {
    let r = compressed_words(signature.r);
    let a = compressed_words(owner);

    let mut state = state_bits([
        Field::from(H0[0]),
        Field::from(H0[1]),
        Field::from(H0[2]),
        Field::from(H0[3]),
        Field::from(H0[4]),
        Field::from(H0[5]),
        Field::from(H0[6]),
        Field::from(H0[7]),
    ]);
    let blocks = (WORDS + 8) / 16;
    let mut block = 0usize;
    while block < blocks {
        let mut words = [Field::from(0u8); 16];
        let mut i = 0usize;
        while i < 16 {
            let at = 16 * block + i;
            words[i] = if at < 4 {
                r[at]
            } else if at < 8 {
                a[at - 4]
            } else {
                message[at - 8]
            };
            i += 1;
        }
        state = compress(state, words);
        block += 1;
    }

    owner.verify(signature, digest_mod_l(state));

    a
}

/// `2^(86·i) mod L` for each 86-bit chunk of the 512-bit digest, in 3 × 86-bit limbs.
const CHUNK_WEIGHTS: [[u128; 3]; 6] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [19830403468201221976807597, 77371252455313677834835860, 1208925819614629174706175],
    [67231563199607832904586221, 29970092723930014814469963, 1208925819591681267293448],
    [75868334026501909217937352, 62378939891101593411739964, 955873053178556060468422],
];

/// The 85 little-endian bits of a 3 x 85-bit limb.
pub fn bits85(limb: Field) -> [Field; 85] {
    let mut bits = [Field::from(0u8); 85];
    let mut acc = Field::from(0u8);
    let mut pow = Field::from(1u8);
    let mut i = 0usize;
    while i < 85 {
        let bit = Field::hint_bit(limb, i);
        bit.require_bool();
        bits[i] = bit;
        acc = acc + bit * pow;
        pow = pow + pow;
        i += 1;
    }
    require_eq(acc, limb);
    bits
}

/// A point's compressed form, `y` with `x`'s parity in bit 255, as its 32 little-endian bytes.
pub fn compressed_bytes(point: PointL) -> [Field; 32] {
    let mut bits = [Field::from(0u8); 256];
    let mut limb = 0usize;
    while limb < 3 {
        let limb_bits = bits85(point.y.limbs[limb]);
        let mut i = 0usize;
        while i < 85 {
            bits[85 * limb + i] = limb_bits[i];
            i += 1;
        }
        limb += 1;
    }
    bits[255] = bits85(point.x.limbs[0])[0];

    let mut bytes = [Field::from(0u8); 32];
    let mut byte = 0usize;
    while byte < 32 {
        let mut bit = 0usize;
        while bit < 8 {
            bytes[byte] = bytes[byte] + bits[8 * byte + bit] * Field::from(1u64 << bit);
            bit += 1;
        }
        byte += 1;
    }
    bytes
}

/// The compressed form as four big-endian 64-bit words, the order in which SHA-512 reads it.
pub fn compressed_words(point: PointL) -> [Field; 4] {
    let bytes = compressed_bytes(point);
    let mut words = [Field::from(0u8); 4];
    let mut word = 0usize;
    while word < 4 {
        words[word] = word_of(bytes, 8 * word);
        word += 1;
    }
    words
}

/// The big-endian 64-bit word of `bytes[at..at + 8]`.
pub fn word_of<const N: usize>(bytes: [Field; N], at: usize) -> Field {
    let mut value = Field::from(0u8);
    let mut i = 0usize;
    while i < 8 {
        value = value + bytes[at + i] * Field::from(1u64 << (8 * (7 - i)));
        i += 1;
    }
    value
}

/// The digest as a little-endian 512-bit integer, reduced mod L. Byte `8j + i` of the digest is
/// byte `7 - i` of word `j`, counted from the low end.
fn digest_mod_l(state: [[Field; 64]; 8]) -> Scalar {
    let mut bits = [Field::from(0u8); 516];
    let mut word = 0usize;
    while word < 8 {
        let mut byte = 0usize;
        while byte < 8 {
            let mut bit = 0usize;
            while bit < 8 {
                bits[8 * (8 * word + byte) + bit] = state[word][8 * (7 - byte) + bit];
                bit += 1;
            }
            byte += 1;
        }
        word += 1;
    }

    let mut k = Scalar::new([Field::from(0u8); 3]);
    let mut chunk = 0usize;
    while chunk < 6 {
        let mut value = Field::from(0u8);
        let mut pow = Field::from(1u8);
        let mut i = 0usize;
        while i < 86 {
            value = value + bits[86 * chunk + i] * pow;
            pow = pow + pow;
            i += 1;
        }
        let weight = CHUNK_WEIGHTS[chunk];
        let weight = Scalar::new([Field::from(weight[0]), Field::from(weight[1]), Field::from(weight[2])]);
        k = k + Scalar::new([value, Field::from(0u8), Field::from(0u8)]) * weight;
        chunk += 1;
    }
    k
}
