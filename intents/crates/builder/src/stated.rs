//! The instruction section of a stated build (`sdp_intents_spec::builder::CompactSection`) in the
//! layout that a builder hashes in hashed mode. The registry hashes it to check the build, and the
//! recipe's builder reads its instructions from it.

use alloc::vec::Vec;

use sdp_intents_spec::builder::{CompactAddress, CompactSection};
use sdp_intents_spec::{Address, SpecError};

/// The section with each reference replaced by its address in `references`: the stated builder
/// call's accounts, then the stated payer, then the implementation's addresses.
pub fn expand_section(compact: &[u8], references: &[Address]) -> Result<Vec<u8>, SpecError> {
    let address = |compact: CompactAddress<'_>| match compact {
        CompactAddress::Reference(index) => {
            references.get(usize::from(index)).map(|address| address.0).ok_or(SpecError::OutOfBounds)
        }
        CompactAddress::Inline(address) => Ok(*address),
    };

    CompactSection(compact).try_fold(Vec::new(), |mut section, instruction| {
        let instruction = instruction?;
        let data_len = u16::try_from(instruction.data.len()).map_err(|_| SpecError::OutOfBounds)?;
        section.extend_from_slice(&address(instruction.program)?);
        section.push(instruction.num_accounts);
        section.extend_from_slice(&data_len.to_le_bytes());

        for account in instruction.accounts() {
            let (account, role) = account?;
            section.extend_from_slice(&address(account)?);
            section.push(role);
        }

        section.extend_from_slice(instruction.data);

        Ok(section)
    })
}
