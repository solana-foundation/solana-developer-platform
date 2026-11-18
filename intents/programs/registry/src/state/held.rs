//! The memory account of held guards (`sdp_intents_lighthouse::HeldGuards`): the payer, then each
//! guarded account's owner, lamports, a `u16` data length, and the first bytes of its data. Its
//! address is the PDA of `"guards"` and the payer, and it lives for one transaction.

use anchor_lang::prelude::*;

#[account]
pub struct HeldGuardsV1 {
    pub payer: Address,
}

/// The discriminator and the payer, which the snapshot follows.
pub const FIXED_LEN: usize = 8 + core::mem::size_of::<HeldGuardsV1>();

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_is_pinned() {
        assert_eq!(FIXED_LEN, 40);
    }
}
