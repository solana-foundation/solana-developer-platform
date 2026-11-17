//! Instructions passed as data to `check_intent` and run by the program that calls it (`DESIGN.md`,
//! 4.7). Each account is an index into the accounts of the instruction that carries them, so an
//! address costs one byte of the transaction, or none in a lookup table.
//!
//! The layout is a count, then for each instruction an [`IndexedHeaderV1`], `num_accounts`
//! entries of [`IndexedMetaV1`], and `data_len` bytes of data. `check_intent` expands it into the
//! builder's instruction section to compare it with the builder's hash.

use bytemuck::{Pod, Zeroable};

use crate::region::Cursor;
use crate::{AccountRole, PodU16, SpecError};

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct IndexedHeaderV1 {
    pub program: u8,
    pub num_accounts: u8,
    pub data_len: PodU16,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct IndexedMetaV1 {
    pub account: u8,
    pub role: u8,
}

impl IndexedMetaV1 {
    pub fn role(&self) -> Result<AccountRole, SpecError> {
        AccountRole::try_from(self.role)
    }
}

#[derive(Clone, Copy, Debug)]
pub struct IndexedInstruction<'a> {
    pub program: u8,
    pub accounts: &'a [IndexedMetaV1],
    pub data: &'a [u8],
}

/// The instructions in order. `parse` checks the whole layout and every role once.
#[derive(Clone, Copy)]
pub struct IndexedInstructions<'a> {
    cursor: Cursor<'a>,
    remaining: u8,
}

impl<'a> IndexedInstructions<'a> {
    pub fn parse(bytes: &'a [u8]) -> Result<Self, SpecError> {
        let mut cursor = Cursor::new(bytes);
        let [count] = *cursor.fixed::<[u8; 1]>()?;
        let instructions = Self { cursor, remaining: count };

        let mut check = instructions;
        check.try_for_each(|instruction| instruction?.accounts.iter().try_for_each(|meta| meta.role().map(|_| ())))?;
        check.cursor.finish()?;

        Ok(instructions)
    }

    pub fn len(&self) -> usize {
        usize::from(self.remaining)
    }

    pub fn is_empty(&self) -> bool {
        self.remaining == 0
    }

    fn read(&mut self) -> Result<IndexedInstruction<'a>, SpecError> {
        let header: &IndexedHeaderV1 = self.cursor.fixed()?;
        let accounts = self.cursor.entries(usize::from(header.num_accounts))?;
        let data = self.cursor.take(usize::from(header.data_len.get()))?;

        Ok(IndexedInstruction { program: header.program, accounts, data })
    }
}

impl<'a> Iterator for IndexedInstructions<'a> {
    type Item = Result<IndexedInstruction<'a>, SpecError>;

    fn next(&mut self) -> Option<Self::Item> {
        self.remaining = self.remaining.checked_sub(1)?;
        let instruction = self.read();

        if instruction.is_err() {
            self.remaining = 0;
        }

        Some(instruction)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_is_pinned() {
        assert_eq!(core::mem::size_of::<IndexedHeaderV1>(), 4);
        assert_eq!(core::mem::size_of::<IndexedMetaV1>(), 2);
    }

    #[test]
    fn parses_instructions_and_refuses_extra_bytes() {
        let bytes = [1, 7, 2, 2, 0, 0, 1, 1, 3, 0xaa, 0xbb];
        let instructions: Vec<_> = IndexedInstructions::parse(&bytes).unwrap().map(Result::unwrap).collect();

        assert_eq!(instructions.len(), 1);
        assert_eq!(instructions[0].program, 7);
        assert_eq!(instructions[0].accounts[1], IndexedMetaV1 { account: 1, role: 3 });
        assert_eq!(instructions[0].data, [0xaa, 0xbb]);
        assert_eq!(IndexedInstructions::parse(&[&bytes[..], &[0]].concat()).err(), Some(SpecError::LengthMismatch));
    }

    #[test]
    fn refuses_a_bad_role() {
        let bytes = [1, 0, 1, 0, 0, 0, 4];

        assert_eq!(IndexedInstructions::parse(&bytes).err(), Some(SpecError::BadCode));
    }
}
