//! The upgradeable loader's account states: a buffer's variant and authority come before its
//! executable, a program's variant before its program data's address, and a program data's variant
//! and slot before its authority.

use pinocchio::address::Address;

/// `BPFLoaderUpgradeab1e11111111111111111111111`.
pub const LOADER: Address = Address::new_from_array([
    2, 168, 246, 145, 78, 136, 161, 176, 226, 16, 21, 62, 247, 99, 174, 43, 0, 194, 185, 61, 22, 193, 36, 210, 192, 83,
    122, 16, 4, 128, 0, 0,
]);

pub const BUFFER: u32 = 1;
pub const PROGRAM: u32 = 2;
pub const PROGRAM_DATA: u32 = 3;
pub const BUFFER_HEADER: usize = 4 + 1 + 32;
const SLOT_LEN: usize = 8;

/// The loader account's bytes after its `u32` variant, or `None` when the variant is not `expected`.
pub fn state(bytes: &[u8], expected: u32) -> Option<&[u8]> {
    let (variant, rest) = bytes.split_first_chunk::<4>()?;

    (u32::from_le_bytes(*variant) == expected).then_some(rest)
}

/// The authority that a buffer names, or `None` for another account or a buffer with none.
pub fn buffer_authority(bytes: &[u8]) -> Option<&[u8; 32]> {
    authority_of(state(bytes, BUFFER)?)
}

/// The upgrade authority that a program data names, or `None` for another account or a program
/// that is no longer upgradeable.
pub fn program_data_authority(bytes: &[u8]) -> Option<&[u8; 32]> {
    authority_of(state(bytes, PROGRAM_DATA)?.get(SLOT_LEN..)?)
}

/// An `Option<Pubkey>` that is set.
fn authority_of(bytes: &[u8]) -> Option<&[u8; 32]> {
    let (tag, key) = bytes.split_first()?;

    (*tag == 1).then(|| key.first_chunk::<32>()).flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loader_is_the_upgradeable_loader() {
        assert_eq!(LOADER, "BPFLoaderUpgradeab1e11111111111111111111111".parse::<Address>().unwrap());
    }
}
