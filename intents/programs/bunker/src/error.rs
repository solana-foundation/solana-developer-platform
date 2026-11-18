use anchor_lang::prelude::*;

#[error_code]
pub enum BunkerError {
    #[msg("An account is not the one that the bunker expects")]
    WrongAccount,
    #[msg("The instruction data does not parse")]
    BadData,
    #[msg("The instruction before execute is not one Ed25519 signature over its own data")]
    NotSigned,
    #[msg("The Ed25519 signature is not the owner's")]
    WrongSigner,
    #[msg("The owner signed other text than the intent's, with this bunker's nonce and the expiry")]
    WrongText,
    #[msg("The vault pays no fee and no rent")]
    VaultPays,
    #[msg("The text names a slot that the SlotHashes sysvar no longer holds")]
    StaleText,
}
