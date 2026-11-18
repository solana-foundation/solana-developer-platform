use core::ops::Range;

use crate::InnerError;

/// The rent cap before the counts of `SegmentLayout`, and the expiry after them.
const RENT_CAP_LEN: usize = 8;
const LAYOUT_COUNTS_LEN: usize = 4;

/// What a caller reads of the check's data.
pub struct CheckData<'a> {
    pub expires_at: u64,
    chain_len: usize,
    guarded: usize,
    pub(crate) instructions: &'a [u8],
}

impl<'a> CheckData<'a> {
    /// The intent, the outputs, the bumps, and the builder's bumps, each a `Vec<u8>`, then the
    /// layout, `chain_len`, the instructions, and the witnesses of the intent outputs, which only
    /// the registry reads.
    pub fn read(check: &'a [u8]) -> Result<Self, InnerError> {
        let mut reader = Reader { bytes: check, at: 8 };

        for _ in 0..4 {
            reader.vec()?;
        }

        reader.take(RENT_CAP_LEN)?;
        let [guarded, ..] =
            *reader.take(LAYOUT_COUNTS_LEN)?.first_chunk::<LAYOUT_COUNTS_LEN>().ok_or(InnerError::BadData)?;
        let expires_at = u64::from_le_bytes(*reader.take(8)?.first_chunk::<8>().ok_or(InnerError::BadData)?);
        let [chain_len] = *reader.take(1)?.first_chunk::<1>().ok_or(InnerError::BadData)?;
        let instructions = reader.vec()?;
        reader.vec()?;

        if reader.at != check.len() {
            return Err(InnerError::BadData);
        }

        Ok(Self { expires_at, chain_len: usize::from(chain_len), guarded: usize::from(guarded), instructions })
    }

    /// Where the guarded accounts are among the indexed accounts.
    pub(crate) fn guarded_range(&self) -> Result<Range<usize>, InnerError> {
        let end = self.chain_len.checked_add(self.guarded).ok_or(InnerError::BadData)?;

        Ok(self.chain_len..end)
    }
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, len: usize) -> Result<&'a [u8], InnerError> {
        let end = self.at.checked_add(len).ok_or(InnerError::BadData)?;
        let bytes = self.bytes.get(self.at..end).ok_or(InnerError::BadData)?;
        self.at = end;

        Ok(bytes)
    }

    /// A borsh `Vec<u8>`: a `u32` length, then the bytes.
    fn vec(&mut self) -> Result<&'a [u8], InnerError> {
        let len = u32::from_le_bytes(*self.take(4)?.first_chunk::<4>().ok_or(InnerError::BadData)?);

        self.take(usize::try_from(len).map_err(|_| InnerError::BadData)?)
    }
}
