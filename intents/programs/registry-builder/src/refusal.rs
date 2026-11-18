use anchor_lang::prelude::Result;
use pinocchio::error::ProgramError;
use sdp_intents_builder::{Build, BuildError};

/// A precondition of a registry change that does not hold. The registry would refuse the change
/// too, but a refusal names the reason before anyone signs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    BadId,
    NoVersion,
    ExtraVersion,
    NoOrganization,
    NoDocument,
    AmbiguousName,
    WrongKind,
    NotImplemented,
    VersionNotLive,
    NotTheAuthority,
    AlreadyApproved,
    NotApproved,
    RemovesHead,
    WrongReplacement,
    BadRole,
    NoNewAuthority,
    NotABuffer,
    BadDocument,
    AlreadyPublished,
    NoInterfaceVersion,
}

impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::BadId => "badId",
            Self::NoVersion => "noVersion",
            Self::ExtraVersion => "extraVersion",
            Self::NoOrganization => "noOrganization",
            Self::NoDocument => "noDocument",
            Self::AmbiguousName => "ambiguousName",
            Self::WrongKind => "wrongKind",
            Self::NotImplemented => "notImplemented",
            Self::VersionNotLive => "versionNotLive",
            Self::NotTheAuthority => "notTheAuthority",
            Self::AlreadyApproved => "alreadyApproved",
            Self::NotApproved => "notApproved",
            Self::RemovesHead => "removesHead",
            Self::WrongReplacement => "wrongReplacement",
            Self::BadRole => "badRole",
            Self::NoNewAuthority => "noNewAuthority",
            Self::NotABuffer => "notABuffer",
            Self::BadDocument => "badDocument",
            Self::AlreadyPublished => "alreadyPublished",
            Self::NoInterfaceVersion => "noInterfaceVersion",
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            Self::BadId => {
                "an id is organization/name or organization/name@major.minor.patch, in letters, digits, '.', '-', and '_'"
            }
            Self::NoVersion => "the id names no version, and the change needs one",
            Self::ExtraVersion => "the id names a version, and the change applies to the whole document",
            Self::NoOrganization => "the registry holds no organization of that name",
            Self::NoDocument => "the organization holds no document of that name",
            Self::AmbiguousName => "the organization holds documents of more than one kind with that name",
            Self::WrongKind => "the document is of another kind than the change needs",
            Self::NotImplemented => "the implementation does not implement the interface",
            Self::VersionNotLive => "the version is not published, or it was removed",
            Self::NotTheAuthority => "the signer is not the authority that the change needs",
            Self::AlreadyApproved => "the interface approves that version already",
            Self::NotApproved => "the interface does not approve it",
            Self::RemovesHead => "the version is the head; move the head first",
            Self::WrongReplacement => "the replacement is not another document of the same kind and interface",
            Self::BadRole => "the role is update, approve, or organization",
            Self::NoNewAuthority => "an organization needs a new authority",
            Self::NotABuffer => "the account is not a registry buffer",
            Self::BadDocument => "the buffer does not hold a valid document",
            Self::AlreadyPublished => "the version is published already, or it was removed",
            Self::NoInterfaceVersion => "the interface does not list the version that the implementation names",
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

impl From<BuildError> for Stop {
    fn from(error: BuildError) -> Self {
        Self::Failed(error.into())
    }
}
