//! A cursor over instruction data that the program reads in place: a spend's prefix.

use anchor_lang::prelude::*;

use crate::error::PrivateEarnError;

pub(crate) struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    pub(crate) fn at(bytes: &'a [u8], at: usize) -> Self {
        Self { bytes, at }
    }

    pub(crate) fn byte(&mut self) -> Result<u8> {
        let [byte] = *self.take(1)?.first_chunk::<1>().ok_or(PrivateEarnError::BadData)?;

        Ok(byte)
    }

    pub(crate) fn skip(&mut self, len: usize) -> Result<()> {
        self.take(len).map(drop)
    }

    pub(crate) fn take(&mut self, len: usize) -> Result<&'a [u8]> {
        let end = self.at.checked_add(len).ok_or(PrivateEarnError::BadData)?;
        let bytes = self.bytes.get(self.at..end).ok_or(PrivateEarnError::BadData)?;
        self.at = end;

        Ok(bytes)
    }

    pub(crate) fn option_hash(&mut self) -> Result<Option<[u8; 32]>> {
        match self.byte()? {
            0 => Ok(None),
            1 => Ok(Some(*self.take(32)?.first_chunk::<32>().ok_or(PrivateEarnError::BadData)?)),
            _ => Err(PrivateEarnError::BadData.into()),
        }
    }

    /// A `u16`-length byte vector, as wincode writes a ciphertext.
    #[cfg(feature = "private")]
    pub(crate) fn u16_vec(&mut self) -> Result<&'a [u8]> {
        let len = u16::from_le_bytes(*self.take(2)?.first_chunk::<2>().ok_or(PrivateEarnError::BadData)?);

        self.take(usize::from(len))
    }
}
