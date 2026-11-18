//! The upgradeable loader's account states: a buffer's variant and authority come before its
//! executable, a program's variant before its program data's address, and a program data's variant
//! and slot before its authority.

use pinocchio::address::Address;

use crate::refusal::Refusal;

pub const LOADER: Address = Address::from_str_const("BPFLoaderUpgradeab1e11111111111111111111111");

pub const BUFFER: u32 = 1;
pub const PROGRAM: u32 = 2;
pub const PROGRAM_DATA: u32 = 3;
pub const BUFFER_HEADER: usize = 4 + 1 + 32;
pub const PROGRAM_DATA_AUTHORITY: usize = 4 + 8;

/// The loader account's bytes after its `u32` variant, when the variant is `expected`.
pub fn state(bytes: &[u8], expected: u32) -> Result<&[u8], Refusal> {
    let (variant, rest) = bytes.split_first_chunk::<4>().ok_or(Refusal::NotUpgradeable)?;

    match u32::from_le_bytes(*variant) == expected {
        true => Ok(rest),
        false => Err(Refusal::NotUpgradeable),
    }
}

/// An `Option<Pubkey>` that is set.
pub fn authority_of(bytes: &[u8]) -> Option<&[u8; 32]> {
    let (tag, key) = bytes.split_first()?;

    (*tag == 1).then(|| key.first_chunk::<32>()).flatten()
}
