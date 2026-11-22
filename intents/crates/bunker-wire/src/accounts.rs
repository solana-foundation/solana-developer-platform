use alloc::vec::Vec;
use sdp_intents_spec::{Address, SpecError};

use crate::{WireResult, FORMAT_VERSION, MAX_EXPANDED_CHECK};

pub(crate) fn encode(bytes: &[u8], accounts: &[Address]) -> WireResult<Vec<u8>> {
    let length = u16::try_from(bytes.len()).map_err(|_| SpecError::TooLarge)?;
    let mut encoded = [alloc::vec![FORMAT_VERSION], length.to_le_bytes().to_vec()].concat();
    let mut at = 0usize;

    while at < bytes.len() {
        if let Some(index) = account_at(bytes, at, accounts) {
            write_reference(&mut encoded, index)?;
            at = at.checked_add(32).ok_or(SpecError::TooLarge)?;
        } else {
            let start = at;
            at = at.checked_add(1).ok_or(SpecError::TooLarge)?;

            while at < bytes.len() && at.saturating_sub(start) < 128 && account_at(bytes, at, accounts).is_none() {
                at = at.checked_add(1).ok_or(SpecError::TooLarge)?;
            }

            let length = at.checked_sub(start).and_then(|length| length.checked_sub(1)).ok_or(SpecError::TooLarge)?;
            encoded.push(u8::try_from(length).map_err(|_| SpecError::TooLarge)?);
            encoded.extend_from_slice(bytes.get(start..at).ok_or(SpecError::Truncated)?);
        }
    }

    Ok(encoded)
}

fn account_at(bytes: &[u8], at: usize, accounts: &[Address]) -> Option<usize> {
    let key = bytes.get(at..)?.first_chunk::<32>()?;

    accounts.iter().position(|account| &account.0 == key)
}

fn write_reference(encoded: &mut Vec<u8>, index: usize) -> WireResult<()> {
    let index = u8::try_from(index).map_err(|_| SpecError::BadIndex)?;
    if index < 127 {
        encoded.push(index.checked_add(128).ok_or(SpecError::BadIndex)?);
    } else {
        encoded.extend_from_slice(&[255, index]);
    }

    Ok(())
}

pub(crate) struct Chunks<'a> {
    bytes: &'a [u8],
    accounts: &'a [Address],
    left: usize,
}

impl<'a> Chunks<'a> {
    pub(crate) fn parse(bytes: &'a [u8], accounts: &'a [Address]) -> WireResult<Self> {
        let (&[version, a, b], bytes) = bytes.split_first_chunk::<3>().ok_or(SpecError::Truncated)?;
        if version != FORMAT_VERSION {
            return Err(SpecError::UnsupportedVersion);
        }

        let left = usize::from(u16::from_le_bytes([a, b]));
        if left > MAX_EXPANDED_CHECK {
            return Err(SpecError::TooLarge);
        }

        Ok(Self { bytes, accounts, left })
    }

    fn chunk(&mut self) -> WireResult<&'a [u8]> {
        let (&tag, rest) = self.bytes.split_first().ok_or(SpecError::Truncated)?;
        self.bytes = rest;
        let chunk = match tag {
            0..=127 => {
                let length = usize::from(tag).checked_add(1).ok_or(SpecError::TooLarge)?;
                let (literal, rest) = self.bytes.split_at_checked(length).ok_or(SpecError::Truncated)?;
                self.bytes = rest;

                literal
            }
            128..=254 => &self.accounts.get(usize::from(tag.saturating_sub(128))).ok_or(SpecError::BadIndex)?.0,
            255 => {
                let (&index, rest) = self.bytes.split_first().ok_or(SpecError::Truncated)?;
                self.bytes = rest;

                &self.accounts.get(usize::from(index)).ok_or(SpecError::BadIndex)?.0
            }
        };
        self.left = self.left.checked_sub(chunk.len()).ok_or(SpecError::LengthMismatch)?;

        Ok(chunk)
    }
}

impl<'a> Iterator for Chunks<'a> {
    type Item = WireResult<&'a [u8]>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.bytes.is_empty() && self.left == 0 {
            return None;
        }

        let chunk = self.chunk();
        if chunk.is_err() {
            self.bytes = &[];
            self.left = 0;
        }

        Some(chunk)
    }
}
