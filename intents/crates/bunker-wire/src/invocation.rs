use alloc::vec::Vec;
use sdp_intents_spec::wire::{DocumentHeaderV1, DocumentIdV1, IntentDocV1};
use sdp_intents_spec::{Address, Intent, SpecError};

use crate::accounts::{encode, Chunks};
use crate::{WireResult, MAX_EXPANDED_CHECK};

pub const VERSION_DOCUMENT_OFFSET: usize = 22;
const ID_LEN: usize = 70;
pub const INTENT_PREFIX_LEN: usize = 151;
const _: () = {
    assert!(core::mem::size_of::<DocumentIdV1>() == ID_LEN);
    assert!(DocumentHeaderV1::LEN == 11);
    assert!(core::mem::offset_of!(IntentDocV1, flags) == INTENT_PREFIX_LEN);
};

pub struct VersionIds<'a> {
    pub interface: &'a [u8; ID_LEN],
    pub implementation: &'a [u8; ID_LEN],
}

pub fn compact(check: &[u8], accounts: &[Address]) -> WireResult<Vec<u8>> {
    if check.len() > MAX_EXPANDED_CHECK {
        return Err(SpecError::TooLarge);
    }

    let rest = check.get(8..).ok_or(SpecError::Truncated)?;
    let (length, rest) = rest.split_first_chunk::<4>().ok_or(SpecError::Truncated)?;
    let length = usize::try_from(u32::from_le_bytes(*length)).map_err(|_| SpecError::TooLarge)?;
    let (intent, rest) = rest.split_at_checked(length).ok_or(SpecError::Truncated)?;
    Intent::parse(intent)?;
    let tail = intent.get(INTENT_PREFIX_LEN..).ok_or(SpecError::Truncated)?;
    if intent.get(..DocumentHeaderV1::LEN) != Some(header(intent.len())?.as_slice()) {
        return Err(SpecError::UnsupportedVersion);
    }

    let tail_len = u16::try_from(tail.len()).map_err(|_| SpecError::TooLarge)?;
    encode(&[&tail_len.to_le_bytes()[..], tail, rest].concat(), accounts)
}

pub struct Invocation {
    bytes: Vec<u8>,
    tail_len: usize,
}

impl Invocation {
    pub fn decode(bytes: &[u8], accounts: &[Address]) -> WireResult<Self> {
        let bytes = Chunks::parse(bytes, accounts)?.try_fold(Vec::new(), |mut bytes, chunk| {
            bytes.extend_from_slice(chunk?);

            Ok::<_, SpecError>(bytes)
        })?;
        let [a, b] = *bytes.first_chunk::<2>().ok_or(SpecError::Truncated)?;
        let tail_len = usize::from(u16::from_le_bytes([a, b]));
        let decoded = Self { bytes, tail_len };
        decoded.tail()?;

        Ok(decoded)
    }

    pub fn expand(&self, ids: VersionIds<'_>, discriminator: &[u8; 8]) -> WireResult<Vec<u8>> {
        let tail = self.tail()?;
        let intent_len = INTENT_PREFIX_LEN.checked_add(tail.len()).ok_or(SpecError::TooLarge)?;
        let length = u32::try_from(intent_len).map_err(|_| SpecError::TooLarge)?.to_le_bytes();
        let after = self.tail_len.checked_add(2).ok_or(SpecError::TooLarge)?;
        let check = [
            discriminator.as_slice(),
            &length,
            &header(intent_len)?,
            ids.interface,
            ids.implementation,
            tail,
            self.bytes.get(after..).ok_or(SpecError::Truncated)?,
        ]
        .concat();
        if check.len() > MAX_EXPANDED_CHECK {
            return Err(SpecError::TooLarge);
        }

        Ok(check)
    }

    pub fn input(&self, index: u8) -> WireResult<&[u8]> {
        let tail = self.tail()?;
        let &[_, a, b, count, c, d, _, _, ..] = tail else { return Err(SpecError::Truncated) };
        if index >= count {
            return Err(SpecError::BadIndex);
        }

        let table =
            usize::from(u16::from_le_bytes([a, b])).checked_sub(INTENT_PREFIX_LEN).ok_or(SpecError::OutOfBounds)?;
        let pool =
            usize::from(u16::from_le_bytes([c, d])).checked_sub(INTENT_PREFIX_LEN).ok_or(SpecError::OutOfBounds)?;
        let at = usize::from(index)
            .checked_mul(4)
            .and_then(|offset| table.checked_add(offset))
            .ok_or(SpecError::TooLarge)?;
        let &[a, b, c, d] = tail.get(at..).and_then(|bytes| bytes.first_chunk::<4>()).ok_or(SpecError::Truncated)?;
        let start = pool.checked_add(usize::from(u16::from_le_bytes([a, b]))).ok_or(SpecError::TooLarge)?;
        let end = start.checked_add(usize::from(u16::from_le_bytes([c, d]))).ok_or(SpecError::TooLarge)?;

        tail.get(start..end).ok_or(SpecError::OutOfBounds)
    }

    pub fn num_inputs(&self) -> WireResult<u8> {
        self.tail()?.get(3).copied().ok_or(SpecError::Truncated)
    }

    fn tail(&self) -> WireResult<&[u8]> {
        let end = self.tail_len.checked_add(2).ok_or(SpecError::TooLarge)?;

        self.bytes.get(2..end).ok_or(SpecError::Truncated)
    }
}

fn header(intent_len: usize) -> WireResult<[u8; 11]> {
    let body = intent_len.checked_sub(DocumentHeaderV1::LEN).ok_or(SpecError::Truncated)?;
    let [a, b] = u16::try_from(body).map_err(|_| SpecError::TooLarge)?.to_le_bytes();

    Ok([b'S', b'D', b'P', b'I', 1, 0, 3, a, b, 0, 0])
}
