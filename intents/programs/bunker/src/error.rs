use anchor_lang::prelude::*;

#[error_code]
pub enum BunkerError {
    #[msg("An account is not the one that the bunker expects")]
    WrongAccount,
    #[msg("The instruction data does not parse")]
    BadData,
    #[msg("The signature is not the owner's Ed25519 signature of the text")]
    WrongSignature,
    #[msg("The owner signed other text than the intent's, with this bunker's nonce and the expiry")]
    WrongText,
    #[msg("The text names a slot that the SlotHashes sysvar no longer holds")]
    StaleText,
}
