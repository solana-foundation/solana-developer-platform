use anchor_lang::prelude::Result;
use pinocchio::error::ProgramError;
use sdp_intents_builder::Build;

/// A precondition of the upgrade that does not hold.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    NotUpgradeable,
    NotTheAuthority,
    BufferAuthority,
    NotMetadata,
}

impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::NotUpgradeable => "notUpgradeable",
            Self::NotTheAuthority => "notTheAuthority",
            Self::BufferAuthority => "bufferAuthority",
            Self::NotMetadata => "notMetadata",
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            Self::NotUpgradeable => "the program, its program data, or the buffer is not the upgradeable loader's",
            Self::NotTheAuthority => "the signer is not the program's upgrade authority",
            Self::BufferAuthority => "the buffer's authority is not the signer",
            Self::NotMetadata => {
                "the metadata account is not a mutable metadata account of the program, or the buffer is not a buffer"
            }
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
