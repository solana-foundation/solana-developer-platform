use anchor_lang::prelude::*;

pub const WALLET_LOOKUP_SEED: &[u8] = sdp_intents_bunker_text::BUNKER_WALLET_LOOKUP_SEED;
pub const WALLET_LOOKUP_VERSION: u8 = 1;

#[account]
#[repr(C)]
pub struct WalletLookupV1 {
    pub version: u8,
    pub owner: Address,
    pub bump: u8,
    pub max_message_age_seconds: [u8; 4],
    pub reserved: [u8; 2],
}

const _: () = {
    assert!(core::mem::size_of::<WalletLookupV1>() == 40);
    assert!(core::mem::align_of::<WalletLookupV1>() == 1);
    assert!(core::mem::offset_of!(WalletLookupV1, version) == 0);
    assert!(core::mem::offset_of!(WalletLookupV1, owner) == 1);
    assert!(core::mem::offset_of!(WalletLookupV1, bump) == 33);
    assert!(core::mem::offset_of!(WalletLookupV1, max_message_age_seconds) == 34);
    assert!(core::mem::offset_of!(WalletLookupV1, reserved) == 38);
};
