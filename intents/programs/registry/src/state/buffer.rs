//! A document on its way to `publish`: the key that writes it, the length, then the bytes. Its
//! address is the PDA of `"buffer"`, the writer, and a `u32` that the writer picks.

use anchor_lang::prelude::*;
use pinocchio::account::Ref;

use crate::error::RegistryError;
use crate::state::validated::{Layout, Validated};
use crate::state::wire::PodU16;

#[account]
pub struct BufferV1 {
    pub authority: Address,
    pub document_len: PodU16,
}

/// The discriminator and the fixed part.
pub const FIXED_LEN: usize = 8 + core::mem::size_of::<BufferV1>();

/// The largest document, so that a version account fits the 10,240 bytes that one CPI can
/// allocate. `compiler/src/limits.rs` holds the same limit.
pub const MAX_DOCUMENT_LEN: usize = 10_000;

/// The account is the fixed part and the document of the length that it states.
impl Layout for BufferV1 {
    fn check(data: &[u8]) -> Result<()> {
        let header = fixed(data)?;
        let len = FIXED_LEN.checked_add(usize::from(header.document_len.get()));
        require!(len == Some(data.len()), RegistryError::WrongAccount);

        Ok(())
    }
}

pub type BufferAccount = Validated<BufferV1>;

impl Validated<BufferV1> {
    pub fn writer(&self) -> Result<Address> {
        Ok(fixed(&self.data()?)?.authority)
    }

    pub fn document(&self) -> Result<Ref<'_, [u8]>> {
        Ref::try_map(self.data()?, |data| data.get(FIXED_LEN..).ok_or(()))
            .map_err(|_| RegistryError::WrongAccount.into())
    }
}

pub fn fixed(data: &[u8]) -> Result<&BufferV1> {
    let bytes = data.get(8..FIXED_LEN).ok_or(RegistryError::WrongAccount)?;

    bytemuck::try_from_bytes(bytes).map_err(|_| RegistryError::WrongAccount.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_is_pinned() {
        assert_eq!(core::mem::size_of::<BufferV1>(), 34);
        assert_eq!(FIXED_LEN, 42);
    }
}
