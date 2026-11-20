//! How a builder's handler ends: with what it built, or with the refusal that stopped it. A
//! handler builds in a function that returns `Result<(), Stop<R>>`, and passes the result to
//! [`finish`].

use pinocchio::error::ProgramError;

use crate::{Build, BuildError};

/// A precondition that does not hold, as a builder names it in a `Refused` result.
pub trait Refusal: Copy {
    fn code(self) -> &'static str;
    fn message(self) -> &'static str;
}

/// Why a build stops before it returns instructions.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop<R> {
    Refused(R),
    Failed(ProgramError),
}

/// Ends `build` with what it built, or with the refusal that stopped it.
pub fn finish<R: Refusal>(built: Result<(), Stop<R>>, build: Build<'_>) -> Result<(), ProgramError> {
    match built {
        Ok(()) => Ok(build.finish()?),
        Err(Stop::Refused(refusal)) => Ok(build.refuse(refusal.code(), refusal.message())?),
        Err(Stop::Failed(error)) => Err(error),
    }
}

impl<R: Refusal> From<R> for Stop<R> {
    fn from(refusal: R) -> Self {
        Self::Refused(refusal)
    }
}

impl<R> From<ProgramError> for Stop<R> {
    fn from(error: ProgramError) -> Self {
        Self::Failed(error)
    }
}

impl<R> From<BuildError> for Stop<R> {
    fn from(error: BuildError) -> Self {
        Self::Failed(error.into())
    }
}
