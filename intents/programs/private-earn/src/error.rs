use anchor_lang::prelude::*;

#[error_code]
pub enum PrivateEarnError {
    #[msg("The signer is not the program's upgrade authority")]
    WrongUpgradeAuthority,
    #[msg("An account is not the account that the instruction needs")]
    WrongAccount,
    #[msg("The spend or the inner intent's data does not parse")]
    BadData,
    #[msg("The spend's ring_data_hash does not name this call, its arguments, and its accounts")]
    WrongAction,
    #[msg("A balance of the buffer ends the call lower than it started")]
    FloatDecreased,
    #[msg("A balance of the buffer ends a private call more than one grid step above where it started")]
    FloatChanged,
    #[msg("A public leg of the spend is not one that the signed text allows")]
    WrongLegs,
    #[msg("The proof does not hold for this text, this spend, and this user tree")]
    ProofRefused,
    #[msg("The proof names another root than the one that the registration keeps")]
    UnknownRoot,
    #[msg("The user tree holds no more leaves")]
    TreeFull,
    #[msg("A transfer's outputs name no owner but the shared PDA, or more than one")]
    WrongRecipient,
    #[msg("The text names a slot that the SlotHashes sysvar no longer holds")]
    StaleText,
    #[msg("A token account of the buffer is no longer the buffer's token account at the end of the call")]
    AccountLeftBuffer,
    #[msg("A token account of the buffer ends the call with another delegate, close authority, or state")]
    FloatAuthorityChanged,
}
