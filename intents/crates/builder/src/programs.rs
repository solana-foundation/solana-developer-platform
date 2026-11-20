//! The programs that builders name most.

use pinocchio::address::Address;

pub const SYSTEM: Address = Address::new_from_array([0; 32]);

/// `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`.
pub const TOKEN: Address = Address::new_from_array(sdp_intents_engine::token::TOKEN_PROGRAM.0);

/// `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`.
pub const TOKEN_2022: Address = Address::new_from_array(sdp_intents_engine::token::TOKEN_2022_PROGRAM.0);

/// `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`.
pub const ASSOCIATED_TOKEN: Address = Address::new_from_array(sdp_intents_engine::ASSOCIATED_TOKEN_PROGRAM.0);

/// `MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`, the Memo program v2.
pub const MEMO: Address = Address::new_from_array([
    5, 74, 83, 90, 153, 41, 33, 6, 77, 36, 232, 113, 96, 218, 56, 124, 124, 53, 181, 221, 188, 146, 187, 129, 228, 31,
    168, 64, 65, 5, 68, 141,
]);
