use anchor_lang::prelude::*;

use crate::error::RegistryError;

pub const MAX_ORGANIZATION_NAME: usize = 64;

/// An organization, such as `solana.org`. Its address is the PDA of `"org"` and the SHA-256 of the
/// name, so each name has one organization. Documents name it as their `publisher`.
#[account]
pub struct OrganizationV1 {
    pub authority: Address,
    pub name_hash: [u8; 32],
    pub name_len: u8,
    pub name: [u8; MAX_ORGANIZATION_NAME],
}

impl OrganizationV1 {
    /// The authority that `stored` names. `Address::default()` names the organization authority,
    /// so an index follows a change of it.
    pub fn resolve<'a>(&'a self, stored: &'a Address) -> &'a Address {
        if *stored == Address::default() {
            return &self.authority;
        }

        stored
    }

    /// Whether `signer` is the authority that `stored` names.
    pub fn authorizes(&self, stored: &Address, signer: &Address) -> bool {
        signer == self.resolve(stored)
    }

    pub fn name(&self) -> Option<&[u8]> {
        self.name.get(..usize::from(self.name_len))
    }
}

pub fn check_name(name: &[u8], max_len: usize) -> Result<()> {
    require!(is_name(name, max_len), RegistryError::BadName);

    Ok(())
}

/// A name is a part of an id of at most `max_len` bytes.
pub fn is_name(name: &[u8], max_len: usize) -> bool {
    name.len() <= max_len && sdp_intents_spec::is_id_part(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_is_pinned() {
        assert_eq!(core::mem::size_of::<OrganizationV1>(), 129);
    }

    #[test]
    fn a_name_is_an_id_part() {
        assert!(check_name(b"solana.org", MAX_ORGANIZATION_NAME).is_ok());
        assert!(check_name(b"", MAX_ORGANIZATION_NAME).is_err());
        assert!(check_name(b"solana org", MAX_ORGANIZATION_NAME).is_err());
        assert!(check_name(&[b'a'; 65], MAX_ORGANIZATION_NAME).is_err());
    }
}
