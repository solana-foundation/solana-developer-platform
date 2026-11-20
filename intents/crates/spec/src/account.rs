//! The fixed part of an account that starts with an 8-byte Anchor discriminator.

use bytemuck::Pod;

const DISCRIMINATOR_LEN: usize = 8;

/// The `T` after the discriminator, or `None` when the data is too short. The caller checks the
/// discriminator.
pub fn account_fixed<T: Pod>(data: &[u8]) -> Option<&T> {
    let end = DISCRIMINATOR_LEN.checked_add(core::mem::size_of::<T>())?;

    data.get(DISCRIMINATOR_LEN..end).and_then(|bytes| bytemuck::try_from_bytes(bytes).ok())
}

pub fn account_fixed_mut<T: Pod>(data: &mut [u8]) -> Option<&mut T> {
    let end = DISCRIMINATOR_LEN.checked_add(core::mem::size_of::<T>())?;

    data.get_mut(DISCRIMINATOR_LEN..end).and_then(|bytes| bytemuck::try_from_bytes_mut(bytes).ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::PodU32;

    #[test]
    fn reads_the_bytes_after_the_discriminator() {
        let mut data = [0u8; 12];
        data[8..].copy_from_slice(&7u32.to_le_bytes());

        assert_eq!(account_fixed::<PodU32>(&data).map(|value| value.get()), Some(7));
        assert_eq!(account_fixed::<PodU32>(&data[..11]), None);
    }
}
