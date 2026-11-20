use pinocchio::error::ProgramError;

/// A refusal of the inner intent. Each is a custom error from 7000, so that it never takes a code
/// of the calling program's own errors, which Anchor numbers from 6000.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InnerError {
    WrongAccount,
    BadData,
    /// The check is not the registry instruction that the caller expects.
    WrongCheck,
    /// The registry returned no text.
    NoText,
    /// An instruction of the intent calls the program that runs it.
    CallsCaller,
    /// The PDA pays the network fee or pays rent against its program's policy.
    PdaPays,
    /// The text's labels come from a book that the program's policy refuses.
    WrongBook,
    RentWithoutAssertions,
}

impl From<InnerError> for u32 {
    fn from(error: InnerError) -> Self {
        match error {
            InnerError::WrongAccount => 7000,
            InnerError::BadData => 7001,
            InnerError::WrongCheck => 7002,
            InnerError::NoText => 7003,
            InnerError::CallsCaller => 7004,
            InnerError::PdaPays => 7005,
            InnerError::WrongBook => 7006,
            InnerError::RentWithoutAssertions => 7007,
        }
    }
}

impl From<InnerError> for ProgramError {
    fn from(error: InnerError) -> Self {
        ProgramError::Custom(u32::from(error))
    }
}
