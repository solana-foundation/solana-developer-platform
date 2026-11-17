//! A bunker owner's keys for private spends. The owner's wallet signs the Privacy Rings derivation
//! message once, and Ed25519 signs deterministically, so the nullifier secret that derives from the
//! signature is the same each time and only the owner's wallet gives it. `bunker-register` derives
//! it the same way, so no page can register the owner under another key.

use sha2::{Digest as _, Sha256};
use solana_address::Address;
use spr_hasher::primitives::right_align;
use spr_keypair::{NullifierKey, ShieldedAddress, ViewingKey};
use spr_transaction::LocalShieldedKeys;

use super::field::poseidon;
use super::program::shared_owner;

/// "BNKS", "BNKR" and "BNKL": the tags of the nullifier secret, of a note's mark, and of a user
/// tree leaf, as `circuits/bunker-gadgets` hashes them.
const SECRET_TAG: u64 = 0x424e_4b53;
const MARK_TAG: u64 = 0x424e_4b52;
const LEAF_TAG: u64 = 0x424e_4b4c;
/// SHA-256 of `TSPP/derive/v1`, the application domain of the derivation message.
const DERIVATION_DOMAIN: [u8; 32] = [
    0x1d, 0x32, 0xa8, 0x85, 0x33, 0xaf, 0x12, 0xd3, 0x5e, 0x5a, 0xc6, 0xfc, 0xe8, 0x17, 0xa4, 0xcb, 0x81, 0x0b, 0xcc,
    0x41, 0x15, 0x38, 0x6b, 0x14, 0xa7, 0x8e, 0x8b, 0x2e, 0xf0, 0x9d, 0x86, 0x4c,
];
const DERIVATION_PAYLOAD: &[u8] = b"TSPP/derive/v1";
const VIEWING_DOMAIN: &[u8] = b"sdp-bunker/viewing/v1";
/// A scalar limb of the circuit's Ed25519 signature holds 86 bits.
const LIMB_BITS: usize = 86;

/// The offchain message v0 that `LocalKeys.fromDerivationSeed` signs: the signing domain, version
/// 0, the application domain, format 0, one signer, the signer's key, the length, and the payload.
pub fn derivation_message(owner: &Address) -> Vec<u8> {
    let length = [DERIVATION_PAYLOAD.len().to_le_bytes()[0], 0];

    [&[0xff][..], b"solana offchain", &[0], &DERIVATION_DOMAIN, &[0, 1], owner.as_ref(), &length, DERIVATION_PAYLOAD]
        .concat()
}

/// The owner's key and the secret of its derivation signature.
#[derive(Clone)]
pub struct BunkerOwner {
    key: Address,
    derivation: [u8; 64],
    secret: [u8; 31],
}

impl BunkerOwner {
    /// `derivation` is the owner's signature of [`derivation_message`], R then S, as a wallet
    /// returns it.
    pub fn new(key: Address, derivation: [u8; 64]) -> Result<Self, String> {
        check_point(key.as_array())?;
        check_signature(&derivation)?;

        let (r, s) = derivation.split_at(32);
        let words = big_endian_words(r)?;
        let limbs = scalar_limbs(s.try_into().map_err(text)?);
        let inputs = [SECRET_TAG, words[0], words[1], words[2], words[3]]
            .map(number)
            .into_iter()
            .chain(limbs.map(|limb| right_align(&limb.to_be_bytes())))
            .collect::<Vec<_>>();
        let digest = poseidon(&inputs)?;
        let secret = digest.get(1..).and_then(|bytes| bytes.try_into().ok()).ok_or("a digest has 32 bytes")?;

        Ok(Self { key, derivation, secret })
    }

    pub fn key(&self) -> Address {
        self.key
    }

    /// The derivation signature as the registration circuit takes it: R, then S big-endian.
    pub fn derivation_for_circuit(&self) -> [u8; 64] {
        signature_for_circuit(&self.derivation)
    }

    /// The nullifier secret as a field element, big-endian.
    pub fn secret_field(&self) -> [u8; 32] {
        right_align(&self.secret)
    }

    pub fn nullifier_key(&self) -> NullifierKey {
        NullifierKey::from_secret(self.secret)
    }

    pub fn nullifier_pubkey(&self) -> Result<[u8; 32], String> {
        self.nullifier_key().pubkey().map_err(text)
    }

    /// The data hash that marks each note of this owner.
    pub fn mark(&self) -> Result<[u8; 32], String> {
        self.tagged(MARK_TAG)
    }

    /// The owner's leaf of the user tree. It hides the key and the nullifier key.
    pub fn leaf(&self) -> Result<[u8; 32], String> {
        self.tagged(LEAF_TAG)
    }

    /// The shared PDA's shielded address with this owner's nullifier key. The viewing key derives
    /// from the secret, so only the owner reads the pool's ciphertexts. The owner does not need
    /// them: each spend publishes recovery records (`super::notes`).
    pub fn shielded_keys(&self) -> Result<LocalShieldedKeys, String> {
        let digest: [u8; 32] = Sha256::new().chain_update(VIEWING_DOMAIN).chain_update(self.secret).finalize().into();
        let viewing = ViewingKey::from_bytes(&digest);
        let address = ShieldedAddress::for_pda(&shared_owner(), self.nullifier_pubkey()?, viewing.pubkey());

        LocalShieldedKeys::new(address, vec![viewing], self.nullifier_key()).map_err(text)
    }

    fn tagged(&self, tag: u64) -> Result<[u8; 32], String> {
        let words = big_endian_words(self.key.as_ref())?.map(number);

        poseidon(&[&[number(tag)][..], &words, &[self.nullifier_pubkey()?]].concat())
    }
}

/// An Ed25519 signature as a circuit takes it: R, then S big-endian. A wallet gives S
/// little-endian.
pub fn signature_for_circuit(signature: &[u8; 64]) -> [u8; 64] {
    let mut circuit = *signature;
    if let Some(s) = circuit.get_mut(32..) {
        s.reverse();
    }

    circuit
}

/// Fails unless `bytes` are the one encoding of an Ed25519 point. A circuit's input conversion
/// panics on any other bytes.
pub fn check_point(bytes: &[u8; 32]) -> Result<(), String> {
    let compressed = curve25519_dalek::edwards::CompressedEdwardsY(*bytes);

    match compressed.decompress().map(|point| point.compress().to_bytes()) {
        Some(canonical) if canonical == *bytes => Ok(()),
        _ => Err("the bytes are not an Ed25519 point".to_owned()),
    }
}

/// Fails unless the signature's R is an Ed25519 point.
pub fn check_signature(signature: &[u8; 64]) -> Result<(), String> {
    check_point(signature.first_chunk::<32>().ok_or("a signature has 64 bytes")?)
}

pub(crate) fn number(value: u64) -> [u8; 32] {
    right_align(&value.to_be_bytes())
}

/// The four big-endian 64-bit words of 32 bytes.
pub(crate) fn big_endian_words(bytes: &[u8]) -> Result<[u64; 4], String> {
    let (words, []) = bytes.as_chunks::<8>() else { return Err("the bytes are not whole words".to_owned()) };
    let words: &[[u8; 8]; 4] = words.try_into().map_err(text)?;

    Ok(words.map(u64::from_be_bytes))
}

/// The three little-endian 86-bit limbs of a little-endian scalar.
fn scalar_limbs(scalar: &[u8; 32]) -> [u128; 3] {
    let bit = |index: usize| {
        let byte = scalar.get(index / 8).copied().unwrap_or(0);
        u128::from((byte >> (index % 8)) & 1)
    };

    core::array::from_fn(|limb| {
        (0..LIMB_BITS)
            .fold(0u128, |value, index| value | bit(limb.saturating_mul(LIMB_BITS).saturating_add(index)) << index)
    })
}

fn text(cause: impl core::fmt::Display) -> String {
    cause.to_string()
}
