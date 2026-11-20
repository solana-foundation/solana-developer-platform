//! The SPL Token and Token-2022 programs, the fields of a token account, and how to tell a mint
//! from a token account. Token-2022 keeps the offsets of SPL Token. It pads an account with
//! extensions past the length of a token account, and the byte at that length holds its type.

use core::ops::Range;

use crate::Address;

/// `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`.
pub const TOKEN_PROGRAM: Address = Address([
    6, 221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70, 206, 235, 121, 172, 28, 180, 133, 237, 95, 91, 55, 145,
    58, 140, 245, 133, 126, 255, 0, 169,
]);
/// `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`.
pub const TOKEN_2022_PROGRAM: Address = Address([
    6, 221, 246, 225, 238, 117, 143, 222, 24, 66, 93, 188, 228, 108, 205, 218, 182, 26, 252, 77, 131, 185, 13, 39, 254,
    189, 249, 40, 216, 161, 139, 252,
]);

/// The length of an SPL Token mint, and of a Token-2022 mint before its extensions.
pub const MINT_LEN: usize = 82;
/// The length of a token account, and the offset of a Token-2022 account type.
pub const TOKEN_ACCOUNT_LEN: usize = 165;
/// A multisig. Token-2022 pads an account with extensions so that it never has this length.
const MULTISIG_LEN: usize = 355;

pub const ACCOUNT_TYPE_MINT: u8 = 1;
pub const ACCOUNT_TYPE_ACCOUNT: u8 = 2;

pub const MINT: Range<usize> = 0..32;
pub const OWNER: Range<usize> = 32..64;
pub const AMOUNT: Range<usize> = 64..72;
/// The delegate's `COption`: a 4-byte tag, then the address.
pub const DELEGATE: Range<usize> = 72..108;
pub const DELEGATED_AMOUNT: Range<usize> = 121..129;
/// The close authority's `COption`: a 4-byte tag, then the address.
pub const CLOSE_AUTHORITY: Range<usize> = 129..165;

pub fn is_token_program(owner: &Address) -> bool {
    *owner == TOKEN_PROGRAM || *owner == TOKEN_2022_PROGRAM
}

/// Whether `data`, owned by `owner`, is a mint of either token program.
pub fn is_mint(owner: &Address, data: &[u8]) -> bool {
    (data.len() == MINT_LEN && is_token_program(owner))
        || extension_account_type(owner, data) == Some(ACCOUNT_TYPE_MINT)
}

/// Whether `data`, owned by `owner`, is a token account of either token program.
pub fn is_token_account(owner: &Address, data: &[u8]) -> bool {
    (data.len() == TOKEN_ACCOUNT_LEN && is_token_program(owner))
        || extension_account_type(owner, data) == Some(ACCOUNT_TYPE_ACCOUNT)
}

/// The account type of a Token-2022 account with extensions.
fn extension_account_type(owner: &Address, data: &[u8]) -> Option<u8> {
    if *owner != TOKEN_2022_PROGRAM || data.len() <= TOKEN_ACCOUNT_LEN || data.len() == MULTISIG_LEN {
        return None;
    }

    data.get(TOKEN_ACCOUNT_LEN).copied()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn extended(account_type: u8) -> [u8; 200] {
        let mut data = [0; 200];
        data[TOKEN_ACCOUNT_LEN] = account_type;
        data
    }

    #[test]
    fn a_mint_a_token_account_and_a_multisig_are_told_apart() {
        let other = Address([9; 32]);

        assert!(is_mint(&TOKEN_PROGRAM, &[0; MINT_LEN]));
        assert!(is_mint(&TOKEN_2022_PROGRAM, &[0; MINT_LEN]));
        assert!(is_mint(&TOKEN_2022_PROGRAM, &extended(ACCOUNT_TYPE_MINT)));
        assert!(!is_mint(&TOKEN_2022_PROGRAM, &extended(ACCOUNT_TYPE_ACCOUNT)));
        assert!(!is_mint(&TOKEN_PROGRAM, &extended(ACCOUNT_TYPE_MINT)));
        assert!(!is_mint(&TOKEN_2022_PROGRAM, &[0; TOKEN_ACCOUNT_LEN]));
        assert!(!is_mint(&other, &[0; MINT_LEN]));

        assert!(is_token_account(&TOKEN_PROGRAM, &[0; TOKEN_ACCOUNT_LEN]));
        assert!(is_token_account(&TOKEN_2022_PROGRAM, &[0; TOKEN_ACCOUNT_LEN]));
        assert!(is_token_account(&TOKEN_2022_PROGRAM, &extended(ACCOUNT_TYPE_ACCOUNT)));
        assert!(!is_token_account(&TOKEN_2022_PROGRAM, &extended(ACCOUNT_TYPE_MINT)));
        assert!(!is_token_account(&TOKEN_PROGRAM, &extended(ACCOUNT_TYPE_ACCOUNT)));
        assert!(!is_token_account(&TOKEN_PROGRAM, &[0; MINT_LEN]));
        assert!(!is_token_account(&other, &[0; TOKEN_ACCOUNT_LEN]));

        assert!(!is_mint(&TOKEN_2022_PROGRAM, &[ACCOUNT_TYPE_MINT; MULTISIG_LEN]));
        assert!(!is_token_account(&TOKEN_2022_PROGRAM, &[ACCOUNT_TYPE_ACCOUNT; MULTISIG_LEN]));
    }
}
