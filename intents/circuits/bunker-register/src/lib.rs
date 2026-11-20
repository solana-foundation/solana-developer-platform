//! A bunker owner's registration (`DESIGN.md`, 4.17). The owner's wallet signs the Privacy Rings
//! derivation message once, and Ed25519 signs deterministically, so the wallet gives the same
//! signature each time. The nullifier secret derives from that signature, so a page can never put
//! the owner's notes under another nullifier key: the proof shows that the leaf holds the owner's
//! key and the nullifier key of the owner's own signature. The leaf hides both.
//!
//! The message is the offchain message v0 that `LocalKeys.fromDerivationSeed` signs: the signing
//! domain, version 0, the application domain, format 0, one signer, the signer's key, the length,
//! and `TSPP/derive/v1`, 99 bytes in all. SHA-512 of R || A || message takes two blocks.

use bunker_gadgets::ed25519::{self, compressed_bytes, compressed_words, word_of};
use bunker_gadgets::notes::leaf;
use bunker_gadgets::poseidon::{hash1, hash8};
use xark::{Field, Private, Public, circuit, require_eq};
use xark_ed25519::{PointL, Signature};

#[cfg(test)]
mod tests;

/// The bytes of R || A || message, padding included, after R and A.
const MESSAGE_BYTES: usize = 192;
const MESSAGE_WORDS: usize = 24;
/// The message, with the signer's key at `KEY_AT`.
const PREFIX: [u8; 51] = [
    0xff, b's', b'o', b'l', b'a', b'n', b'a', b' ', b'o', b'f', b'f', b'c', b'h', b'a', b'i', b'n', 0x00,
    // sha256("TSPP/derive/v1")
    0x1d, 0x32, 0xa8, 0x85, 0x33, 0xaf, 0x12, 0xd3, 0x5e, 0x5a, 0xc6, 0xfc, 0xe8, 0x17, 0xa4, 0xcb, 0x81, 0x0b, 0xcc,
    0x41, 0x15, 0x38, 0x6b, 0x14, 0xa7, 0x8e, 0x8b, 0x2e, 0xf0, 0x9d, 0x86, 0x4c, 0x00, 0x01,
];
const KEY_AT: usize = 51;
const SUFFIX: [u8; 16] = [14, 0, b'T', b'S', b'P', b'P', b'/', b'd', b'e', b'r', b'i', b'v', b'e', b'/', b'v', b'1'];
const MESSAGE_LEN: usize = 99;
/// "BNKS": the nullifier secret of a derivation signature.
pub const SECRET_TAG: u64 = 0x424e_4b53;
/// A nullifier secret is 31 bytes, as the pool's SDK holds one.
const SECRET_BITS: usize = 248;

#[circuit]
pub fn bunker_register(owner: Private<PointL>, derivation: Private<Signature>, leaf_hash: Public<Field>) {
    let key = compressed_bytes(owner);
    let mut bytes = [Field::from(0u8); MESSAGE_BYTES];
    let mut i = 0usize;
    while i < MESSAGE_BYTES {
        bytes[i] = if i < KEY_AT {
            Field::from(u64::from(PREFIX[i]))
        } else if i < KEY_AT + 32 {
            key[i - KEY_AT]
        } else if i < MESSAGE_LEN {
            Field::from(u64::from(SUFFIX[i - KEY_AT - 32]))
        } else if i == MESSAGE_LEN {
            Field::from(0x80u64)
        } else {
            Field::from(0u8)
        };
        i += 1;
    }

    let mut message = [Field::from(0u8); MESSAGE_WORDS];
    let mut word = 0usize;
    while word < MESSAGE_WORDS {
        message[word] = word_of(bytes, 8 * word);
        word += 1;
    }
    message[MESSAGE_WORDS - 1] = Field::from(((64 + MESSAGE_LEN) * 8) as u64);

    let owner_words = ed25519::verify::<MESSAGE_WORDS>(owner, derivation, message);
    let r = compressed_words(derivation.r);
    let s = derivation.s.limbs;
    let digest = hash8([Field::from(SECRET_TAG), r[0], r[1], r[2], r[3], s[0], s[1], s[2]]);

    let bits = digest.to_bits_canonical();
    let mut secret = Field::from(0u8);
    let mut pow = Field::from(1u8);
    let mut bit = 0usize;
    while bit < SECRET_BITS {
        secret = secret + bits[bit] * pow;
        pow = pow + pow;
        bit += 1;
    }

    require_eq(leaf(owner_words, hash1([secret])), leaf_hash);
}
