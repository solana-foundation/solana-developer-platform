//! The data of `squads-builder`'s `verify_intent_v1`, which a vault transaction stores before each
//! segment of an intent's instructions (`DESIGN.md`, 4.7.1). The propose builder writes it, Squads
//! runs it, and a vote and the service read it.
//!
//! The data is the discriminator, then one borsh `Vec<u8>`, the instruction's one argument. The
//! argument is `at` and `built`, so a reader finds every segment of a message without reading the
//! rest, then the body with each 32-byte value that is one of the check's accounts replaced by a
//! reference to it (`sdp_intents_bunker_wire::reference_accounts`). The body is `tables`,
//! `chain_len`, and `guarded`, one byte each, and `expires_at`, a `u64`. Then come the span's roles,
//! the intent, the outputs, the bumps, the builder's bumps, and the witness, each a `u16` length and
//! its bytes. Squads' compact message bounds an instruction's data by a `u16`.

use alloc::vec::Vec;

use sdp_intents_bunker_wire::{expand_references, reference_accounts};
use sdp_intents_spec::Address;

/// The Anchor discriminator of `verify_intent_v1`.
pub const VERIFY_STORED_INTENT: [u8; 8] = [229, 58, 26, 117, 21, 172, 90, 185];
/// The `expires_at` of a check whose proposer set no expiry. `check_intent` never refuses it.
pub const NO_EXPIRY: u64 = u64::MAX;

/// The stored check data does not parse.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BadStoredCheck;

/// One stored check.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StoredCheck<'a> {
    /// The check's own position in the stored message.
    pub at: u8,
    /// The instructions of the segment, which follow the check.
    pub built: u8,
    /// The lookup tables of the stored message among the check's accounts, after its fixed ones.
    pub tables: u8,
    pub chain_len: u8,
    pub guarded: u8,
    /// The Unix time after which `check_intent` refuses the segment, or [`NO_EXPIRY`].
    pub expires_at: u64,
    /// The builder's role of each account of the segment, in order.
    pub roles: &'a [u8],
    /// The segment's intent, or a stated flow's step as the flow's build holds it.
    pub intent: &'a [u8],
    pub outputs: &'a [u8],
    pub bumps: &'a [u8],
    pub builder_bumps: &'a [u8],
    /// A stated flow's intent, in its first segment, or empty. Each step's check derives its
    /// intent from it, and a vote takes it as its witness.
    pub witness: &'a [u8],
}

/// The position and the length of a stored check's segment, from its data with the discriminator.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StoredSegment {
    pub at: u8,
    pub built: u8,
}

impl StoredSegment {
    /// `None` when `data` is no stored check.
    pub fn of(data: &[u8]) -> Option<Self> {
        let [at, built, ..] = *argument(data).ok()? else { return None };

        Some(Self { at, built })
    }
}

/// The argument of the instruction whose data is `data`, when it is a stored check.
fn argument(data: &[u8]) -> Result<&[u8], BadStoredCheck> {
    let (discriminator, rest) = data.split_first_chunk::<8>().ok_or(BadStoredCheck)?;
    let (len, argument) = rest.split_first_chunk::<4>().ok_or(BadStoredCheck)?;
    let whole = usize::try_from(u32::from_le_bytes(*len)).is_ok_and(|len| len == argument.len());

    match *discriminator == VERIFY_STORED_INTENT && whole {
        true => Ok(argument),
        false => Err(BadStoredCheck),
    }
}

/// A stored check with its account references expanded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExpandedCheck {
    at: u8,
    built: u8,
    body: Vec<u8>,
}

impl ExpandedCheck {
    /// Reads the instruction's data. `accounts` are the instruction's accounts, in order.
    pub fn read(data: &[u8], accounts: &[Address]) -> Result<Self, BadStoredCheck> {
        Self::read_argument(argument(data)?, accounts)
    }

    /// Reads the instruction's one argument, without its length.
    pub fn read_argument(argument: &[u8], accounts: &[Address]) -> Result<Self, BadStoredCheck> {
        let ([at, built], encoded) = argument.split_first_chunk::<2>().ok_or(BadStoredCheck)?;
        let body = expand_references(encoded, accounts).map_err(|_| BadStoredCheck)?;

        Ok(Self { at: *at, built: *built, body })
    }

    pub fn check(&self) -> Result<StoredCheck<'_>, BadStoredCheck> {
        let ([tables, chain_len, guarded], rest) = self.body.split_first_chunk::<3>().ok_or(BadStoredCheck)?;
        let (expires_at, rest) = rest.split_first_chunk::<8>().ok_or(BadStoredCheck)?;
        let mut reader = Reader(rest);
        let check = StoredCheck {
            at: self.at,
            built: self.built,
            tables: *tables,
            chain_len: *chain_len,
            guarded: *guarded,
            expires_at: u64::from_le_bytes(*expires_at),
            roles: reader.vec()?,
            intent: reader.vec()?,
            outputs: reader.vec()?,
            bumps: reader.vec()?,
            builder_bumps: reader.vec()?,
            witness: reader.vec()?,
        };

        match reader.0.is_empty() {
            true => Ok(check),
            false => Err(BadStoredCheck),
        }
    }
}

impl<'a> StoredCheck<'a> {
    /// The instruction's data. `accounts` are the instruction's accounts, in order.
    pub fn write(&self, accounts: &[Address]) -> Result<Vec<u8>, BadStoredCheck> {
        let fixed = [&[self.tables, self.chain_len, self.guarded][..], &self.expires_at.to_le_bytes()].concat();
        let lists = [self.roles, self.intent, self.outputs, self.bumps, self.builder_bumps, self.witness];
        let body = lists.iter().try_fold(fixed, |mut body, list| {
            let len = u16::try_from(list.len()).map_err(|_| BadStoredCheck)?;
            body.extend_from_slice(&len.to_le_bytes());
            body.extend_from_slice(list);

            Ok(body)
        })?;
        let encoded = reference_accounts(&body, accounts).map_err(|_| BadStoredCheck)?;
        let argument = [&[self.at, self.built][..], &encoded].concat();
        let len = u32::try_from(argument.len()).map_err(|_| BadStoredCheck)?;

        Ok([&VERIFY_STORED_INTENT[..], &len.to_le_bytes(), &argument].concat())
    }

    /// The intent that a vote's witness is, from the first check of a message.
    pub fn witness_intent(&self) -> &'a [u8] {
        match self.witness.is_empty() {
            true => self.intent,
            false => self.witness,
        }
    }
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn vec(&mut self) -> Result<&'a [u8], BadStoredCheck> {
        let (len, rest) = self.0.split_first_chunk::<2>().ok_or(BadStoredCheck)?;
        let len = usize::from(u16::from_le_bytes(*len));
        let (bytes, rest) = rest.split_at_checked(len).ok_or(BadStoredCheck)?;
        self.0 = rest;

        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACCOUNT: Address = Address([5; 32]);

    fn check() -> StoredCheck<'static> {
        StoredCheck {
            at: 2,
            built: 3,
            tables: 1,
            chain_len: 4,
            guarded: 0,
            expires_at: 1_700_000_000,
            roles: &[0, 3, 1],
            intent: &[9; 5],
            outputs: &ACCOUNT.0,
            bumps: &[254],
            builder_bumps: &[],
            witness: &[8; 2],
        }
    }

    fn round_trip(data: &[u8]) -> Result<Vec<u8>, BadStoredCheck> {
        ExpandedCheck::read(data, &[ACCOUNT])?.check()?.write(&[ACCOUNT])
    }

    #[test]
    fn the_discriminator_is_anchors() {
        let digest = solana_sha256_hasher::hash(b"global:verify_intent_v1").to_bytes();

        assert_eq!(digest[..8], VERIFY_STORED_INTENT);
    }

    #[test]
    fn a_check_round_trips_names_its_segment_and_references_its_accounts() {
        let data = check().write(&[ACCOUNT]).unwrap();
        let expanded = ExpandedCheck::read(&data, &[ACCOUNT]).unwrap();

        assert_eq!(expanded.check(), Ok(check()));
        assert_eq!(StoredSegment::of(&data), Some(StoredSegment { at: 2, built: 3 }));
        assert_eq!(check().witness_intent(), &[8; 2]);
        assert!(data.len() < check().write(&[]).unwrap().len());
    }

    #[test]
    fn refuses_trailing_bytes_a_short_list_and_another_instruction() {
        let data = check().write(&[ACCOUNT]).unwrap();

        assert_eq!(ExpandedCheck::read(&[&data[..], &[0]].concat(), &[ACCOUNT]), Err(BadStoredCheck));
        assert_eq!(ExpandedCheck::read(&data[..data.len() - 1], &[ACCOUNT]), Err(BadStoredCheck));
        assert_eq!(ExpandedCheck::read(&data, &[]), Err(BadStoredCheck));
        assert_eq!(StoredSegment::of(&[0; 14]), None);
    }

    /// Arbitrary bytes never panic, and every check that reads writes back to the same bytes.
    #[test]
    fn arbitrary_bytes_never_panic() {
        let data = check().write(&[ACCOUNT]).unwrap();

        for end in 0..data.len() {
            let _ = round_trip(&data[..end]);
            let _ = StoredSegment::of(&data[..end]);
        }

        for flipped in 12..data.len() {
            let mut changed = data.clone();
            changed[flipped] ^= 0xff;

            if let Ok(written) = round_trip(&changed) {
                assert_eq!(round_trip(&written), Ok(written));
            }
        }
    }
}
