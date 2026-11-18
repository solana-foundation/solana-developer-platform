//! A stated build's instruction section with each address as a one-byte reference (`stated.rs`). The
//! builder that checks the build already holds most of the addresses: the call of the stated
//! intent's builder and the implementation's address table. It expands the section before it
//! hashes it.
//!
//! allow-verbose: the planner writes these bytes, and a builder reads them.
//!
//! Each instruction is its program, a `u8` count of accounts, a `u16` data length, each account and
//! its role byte, then the data. An address is one byte: an index into the references, or
//! [`INLINE`] and then the 32 bytes. The references are the accounts of the builder call, then the
//! rent payer, then the addresses of the stated intent's implementation.

use crate::SpecError;

/// The byte of an address that the section holds in full.
pub const INLINE: u8 = u8::MAX;

/// An address of a compact section.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CompactAddress<'a> {
    Reference(u8),
    Inline(&'a [u8; 32]),
}

/// One instruction of a compact section.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CompactInstruction<'a> {
    pub program: CompactAddress<'a>,
    pub num_accounts: u8,
    /// Each account's address and role, as [`CompactInstruction::accounts`] reads them.
    accounts: &'a [u8],
    pub data: &'a [u8],
}

impl<'a> CompactInstruction<'a> {
    /// Each account's address and role byte, in order.
    pub fn accounts(&self) -> impl Iterator<Item = Result<(CompactAddress<'a>, u8), SpecError>> + 'a {
        let mut rest = self.accounts;

        (0..self.num_accounts).map(move |_| {
            let address = take_address(&mut rest)?;
            let (role, tail) = rest.split_first().ok_or(SpecError::Truncated)?;
            rest = tail;

            Ok((address, *role))
        })
    }
}

/// The instructions of a compact section, in order.
pub struct CompactSection<'a>(pub &'a [u8]);

impl<'a> Iterator for CompactSection<'a> {
    type Item = Result<CompactInstruction<'a>, SpecError>;

    fn next(&mut self) -> Option<Self::Item> {
        if self.0.is_empty() {
            return None;
        }

        let instruction = self.instruction();

        if instruction.is_err() {
            self.0 = &[];
        }

        Some(instruction)
    }
}

impl<'a> CompactSection<'a> {
    fn instruction(&mut self) -> Result<CompactInstruction<'a>, SpecError> {
        let program = take_address(&mut self.0)?;
        let ([num_accounts, low, high], rest) =
            self.0.split_first_chunk::<3>().map(|(header, rest)| (*header, rest)).ok_or(SpecError::Truncated)?;
        self.0 = rest;

        let start = self.0;
        (0..num_accounts).try_for_each(|_| {
            take_address(&mut self.0)?;
            self.0 = self.0.get(1..).ok_or(SpecError::Truncated)?;

            Ok::<(), SpecError>(())
        })?;
        let accounts = start.get(..start.len().saturating_sub(self.0.len())).ok_or(SpecError::Truncated)?;
        let (data, rest) =
            self.0.split_at_checked(usize::from(u16::from_le_bytes([low, high]))).ok_or(SpecError::Truncated)?;
        self.0 = rest;

        Ok(CompactInstruction { program, num_accounts, accounts, data })
    }
}

fn take_address<'a>(rest: &mut &'a [u8]) -> Result<CompactAddress<'a>, SpecError> {
    let (first, tail) = rest.split_first().ok_or(SpecError::Truncated)?;

    if *first != INLINE {
        *rest = tail;

        return Ok(CompactAddress::Reference(*first));
    }

    let (address, tail) = tail.split_first_chunk::<32>().ok_or(SpecError::Truncated)?;
    *rest = tail;

    Ok(CompactAddress::Inline(address))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_references_and_inline_addresses() {
        let address = [9u8; 32];
        let bytes = [&[INLINE][..], &address, &[2, 3, 0], &[0, 1], &[INLINE], &address, &[0], &[7, 8, 9]].concat();
        let read: Vec<CompactInstruction<'_>> = CompactSection(&bytes).collect::<Result<_, _>>().unwrap();
        let [instruction] = read.as_slice() else { panic!("one instruction") };
        let accounts: Vec<_> = instruction.accounts().collect::<Result<_, _>>().unwrap();

        assert_eq!(instruction.program, CompactAddress::Inline(&address));
        assert_eq!(accounts, [(CompactAddress::Reference(0), 1), (CompactAddress::Inline(&address), 0)]);
        assert_eq!(instruction.data, &[7, 8, 9]);
        assert!(CompactSection(&bytes[..bytes.len() - 1]).any(|instruction| instruction.is_err()));
    }
}
