//! Accounts other than token accounts that a key controls through an authority field: a mint, a
//! stake account, a nonce account, and a program's data account. Rule 3 keeps every authority of a
//! signer input, so these fields of an account whose authority is a signer input must not change.
//! Token accounts have their own guard, which also bounds the amount.
//!
//! The fields leave out what a normal use changes: a mint's supply, a stake account's state and
//! delegation, a nonce, and a program's executable and deploy slot.

use core::ops::Range;

use sdp_intents_spec::token::is_mint;
use sdp_intents_spec::Address;

use crate::guards::GuardedAccount;

/// `Stake11111111111111111111111111111111111111`.
const STAKE_PROGRAM: Address = Address([
    6, 161, 216, 23, 145, 55, 84, 42, 152, 52, 55, 189, 254, 42, 122, 178, 85, 127, 83, 92, 138, 120, 114, 43, 104,
    164, 157, 192, 0, 0, 0, 0,
]);
/// `BPFLoaderUpgradeab1e11111111111111111111111`.
const UPGRADEABLE_LOADER: Address = Address([
    2, 168, 246, 145, 78, 136, 161, 176, 226, 16, 21, 62, 247, 99, 174, 43, 0, 194, 185, 61, 22, 193, 36, 210, 192, 83,
    122, 16, 4, 128, 0, 0,
]);
const SYSTEM_PROGRAM: Address = Address([0; 32]);

const STAKE_LEN: usize = 200;
const NONCE_LEN: usize = 80;
/// `UpgradeableLoaderState::ProgramData`.
const PROGRAM_DATA_TAG: [u8; 4] = [3, 0, 0, 0];
/// The `COption` tag of an SPL mint's authority that is set.
const COPTION_SOME: [u8; 4] = [1, 0, 0, 0];

/// A field of an account that must keep its bytes, and where the keys in it are.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct AuthorityField {
    pub(crate) bytes: Range<u16>,
    /// The tag that must precede a key for the key to be set, at the start of `bytes`.
    pub(crate) set_tag: Option<&'static [u8]>,
    pub(crate) keys: &'static [u16],
}

/// A mint's authority and freeze authority, each a `COption` of a 4-byte tag and the key.
const MINT_FIELDS: &[AuthorityField] = &[
    AuthorityField { bytes: 0..36, set_tag: Some(&COPTION_SOME), keys: &[4] },
    AuthorityField { bytes: 46..82, set_tag: Some(&COPTION_SOME), keys: &[50] },
];
/// A stake account's staker, withdrawer, and lockup with its custodian.
const STAKE_FIELDS: &[AuthorityField] = &[AuthorityField { bytes: 12..124, set_tag: None, keys: &[12, 44, 92] }];
/// A nonce account's authority.
const NONCE_FIELDS: &[AuthorityField] = &[AuthorityField { bytes: 8..40, set_tag: None, keys: &[8] }];
/// A program data account's upgrade authority: an `Option` of a 1-byte tag and the key.
const PROGRAM_DATA_FIELDS: &[AuthorityField] = &[AuthorityField { bytes: 12..45, set_tag: Some(&[1]), keys: &[13] }];

/// The authority fields of `account`, or none when its kind holds none.
pub(crate) fn authority_fields(account: &GuardedAccount<'_>) -> &'static [AuthorityField] {
    let data = account.data;

    if is_mint(&account.owner, data) {
        MINT_FIELDS
    } else if account.owner == STAKE_PROGRAM && data.len() == STAKE_LEN {
        STAKE_FIELDS
    } else if account.owner == SYSTEM_PROGRAM && data.len() == NONCE_LEN {
        NONCE_FIELDS
    } else if account.owner == UPGRADEABLE_LOADER && data.get(..4) == Some(&PROGRAM_DATA_TAG[..]) {
        PROGRAM_DATA_FIELDS
    } else {
        &[]
    }
}

/// Whether `key` is a set authority in one of `fields` of `data`.
pub(crate) fn names_authority(fields: &[AuthorityField], data: &[u8], key: &Address) -> bool {
    fields.iter().any(|field| {
        let start = usize::from(field.bytes.start);
        let set = field.set_tag.is_none_or(|tag| data.get(start..).is_some_and(|rest| rest.starts_with(tag)));

        set && field.keys.iter().any(|at| {
            let at = usize::from(*at);
            data.get(at..).and_then(|rest| rest.get(..32)) == Some(&key.0[..])
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_program_constants_are_their_addresses() {
        let address = |text: &str| Address(solana_address::Address::from_str_const(text).to_bytes());

        assert_eq!(STAKE_PROGRAM, address("Stake11111111111111111111111111111111111111"));
        assert_eq!(UPGRADEABLE_LOADER, address("BPFLoaderUpgradeab1e11111111111111111111111"));
    }

    #[test]
    fn finds_a_set_authority_of_each_kind() {
        let key = Address([7; 32]);
        let mut mint = [0u8; 82];
        mint[..4].copy_from_slice(&COPTION_SOME);
        mint[4..36].copy_from_slice(&key.0);
        let mut unset_mint = mint;
        unset_mint[0] = 0;
        let mut program_data = [0u8; 45];
        program_data[..4].copy_from_slice(&PROGRAM_DATA_TAG);
        program_data[12] = 1;
        program_data[13..45].copy_from_slice(&key.0);
        let mut nonce = [0u8; 80];
        nonce[8..40].copy_from_slice(&key.0);

        let token = sdp_intents_spec::token::TOKEN_PROGRAM;
        let account = |owner, data| GuardedAccount { address: Address([1; 32]), owner, lamports: 1, data };
        let held = |account: GuardedAccount<'_>| names_authority(authority_fields(&account), account.data, &key);

        assert!(held(account(token, &mint)));
        assert!(!held(account(token, &unset_mint)));
        assert!(held(account(UPGRADEABLE_LOADER, &program_data)));
        assert!(held(account(SYSTEM_PROGRAM, &nonce)));
        assert!(!held(account(Address([9; 32]), &nonce)));
    }
}
