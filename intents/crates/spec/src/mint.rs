//! The mint that an `amount` display names, and where its decimals are. A program and an offchain
//! reader use the same values, so the signer's text and a decimal amount agree on the decimals.

use crate::token::is_mint;
use crate::Address;

/// The System program's address, which names SOL as a mint.
pub const NATIVE_MINT: Address = Address([0; 32]);
pub const NATIVE_MINT_DECIMALS: u8 = 9;

/// The offset of `decimals` in an SPL Token or Token-2022 mint.
pub const DECIMALS_OFFSET: usize = 44;

pub use crate::token::MINT_LEN;

/// A mint account as the caller read it.
#[derive(Clone, Copy, Debug)]
pub struct MintAccount<'a> {
    pub owner: &'a Address,
    pub data: &'a [u8],
}

/// SOL's decimals for the System program, and an SPL mint's from its data. `None` when the
/// account is not a mint of Token or Token-2022.
pub fn mint_decimals(mint: &Address, account: Option<MintAccount<'_>>) -> Option<u8> {
    if mint == &NATIVE_MINT {
        return Some(NATIVE_MINT_DECIMALS);
    }

    let account = account?;

    is_mint(account.owner, account.data).then(|| account.data.get(DECIMALS_OFFSET).copied()).flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::token::{TOKEN_2022_PROGRAM, TOKEN_PROGRAM};

    #[test]
    fn sol_has_nine_decimals_and_an_spl_mint_states_its_own() {
        let mut data = [0; MINT_LEN];
        data[DECIMALS_OFFSET] = 6;
        let mint = Address([1; 32]);
        let other = Address([2; 32]);

        assert_eq!(mint_decimals(&NATIVE_MINT, None), Some(9));
        assert_eq!(mint_decimals(&mint, Some(MintAccount { owner: &TOKEN_PROGRAM, data: &data })), Some(6));
        assert_eq!(mint_decimals(&mint, Some(MintAccount { owner: &TOKEN_2022_PROGRAM, data: &data })), Some(6));
        assert_eq!(mint_decimals(&mint, Some(MintAccount { owner: &other, data: &data })), None);
        assert_eq!(mint_decimals(&mint, Some(MintAccount { owner: &TOKEN_PROGRAM, data: &[0; 165] })), None);
        assert_eq!(mint_decimals(&mint, None), None);
    }
}
