use anchor_lang::prelude::Result;
use pinocchio::error::ProgramError;
use sdp_intents_builder::Build;

/// A precondition of the vote that does not hold.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    NotSquads,
    BadAccount,
    WrongTransaction,
    NotAVoter,
    NotActive,
    Stale,
    NotAnExecutor,
    NotApproved,
    TimeLocked,
    NotAnInitiator,
    NotNextIndex,
    NotAVersion,
    BadIntent,
    NotBuildable,
    BadBuild,
    TooLarge,
    NotVaultSigner,
    UnsupportedAction,
    NotTheVault,
}

impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::NotSquads => "notSquads",
            Self::BadAccount => "badAccount",
            Self::WrongTransaction => "wrongTransaction",
            Self::NotAVoter => "notAVoter",
            Self::NotActive => "notActive",
            Self::Stale => "stale",
            Self::NotAnExecutor => "notAnExecutor",
            Self::NotApproved => "notApproved",
            Self::TimeLocked => "timeLocked",
            Self::NotAnInitiator => "notAnInitiator",
            Self::NotNextIndex => "notNextIndex",
            Self::NotAVersion => "notAVersion",
            Self::BadIntent => "badIntent",
            Self::NotBuildable => "notBuildable",
            Self::BadBuild => "badBuild",
            Self::TooLarge => "tooLarge",
            Self::NotVaultSigner => "notVaultSigner",
            Self::UnsupportedAction => "unsupportedAction",
            Self::NotTheVault => "notTheVault",
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            Self::NotSquads => "an account is not the Squads v4 account that the vote needs",
            Self::BadAccount => "a Squads account has data that the builder cannot read",
            Self::WrongTransaction => "the proposal or the transaction belongs to another multisig or index",
            Self::NotAVoter => "the member cannot vote on the multisig",
            Self::NotActive => "the proposal does not take votes",
            Self::Stale => "a later change of the multisig made the proposal stale",
            Self::NotAnExecutor => "the member cannot execute transactions of the multisig",
            Self::NotApproved => "the proposal is not approved",
            Self::TimeLocked => "the multisig's time lock has not passed since the approval",
            Self::NotAnInitiator => "the member cannot propose transactions of the multisig",
            Self::NotNextIndex => "the index is not the multisig's next transaction index",
            Self::NotAVersion => "the interface or the implementation is not a version account of the registry",
            Self::BadIntent => "the stated intent does not bind to its documents, or does not build",
            Self::NotBuildable => "the stated intent's recipe is not static or program, so the builder cannot build it",
            Self::BadBuild => "the planner's build of the stated intent does not parse",
            Self::TooLarge => "the stated intent's instructions do not fit one Squads message",
            Self::NotVaultSigner => "a proposed instruction needs a signer other than the multisig's first vault",
            Self::UnsupportedAction => {
                "the config transaction changes a spending limit, which the builder does not support"
            }
            Self::NotTheVault => "the stated payer is not the multisig's first vault",
        }
    }
}

/// Why a build stops before it returns instructions.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    Refused(Refusal),
    Failed(ProgramError),
}

/// Ends `build` with what it built, or with the refusal that stopped it.
pub fn finish(built: core::result::Result<(), Stop>, build: Build<'_>) -> Result<()> {
    match built {
        Ok(()) => Ok(build.finish()?),
        Err(Stop::Refused(refusal)) => Ok(build.refuse(refusal.code(), refusal.message())?),
        Err(Stop::Failed(error)) => Err(error),
    }
}

impl From<Refusal> for Stop {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

impl From<ProgramError> for Stop {
    fn from(error: ProgramError) -> Self {
        Self::Failed(error)
    }
}
