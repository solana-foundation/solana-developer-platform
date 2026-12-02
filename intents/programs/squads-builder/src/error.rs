use anchor_lang::prelude::*;

/// Why a stored `verify_intent_v1` refused the transaction that Squads executes.
#[error_code]
pub enum VerifyError {
    #[msg("The transaction account is not the Squads vault transaction that executes")]
    WrongTransaction,
    #[msg("The binding signer is not the executing transaction's first ephemeral signer")]
    NotBound,
    #[msg("The payer of the check is not the transaction's vault")]
    NotTheVault,
    #[msg("An instruction of the stored transaction is outside every checked segment, or a segment is malformed")]
    Uncovered,
    #[msg("A role in the stored transaction differs from the role that the check states")]
    WrongRole,
    #[msg("An account of a segment is not among the check's accounts")]
    WrongAccount,
    #[msg("The check's data does not parse")]
    BadData,
}
