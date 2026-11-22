use anchor_lang::prelude::*;

#[error_code]
pub enum BunkerError {
    #[msg("An account is not the one that the bunker expects")]
    WrongAccount,
    #[msg("The instruction data does not parse")]
    BadData,
    #[msg("The signature is not the owner's Ed25519 signature of the text")]
    WrongSignature,
    #[msg("The message is expired, starts in the future, or exceeds the wallet's maximum message lifetime")]
    InvalidWindow,
}
