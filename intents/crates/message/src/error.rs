use core::fmt;
use sdp_intents_planner::PlanError;
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MessageError {
    Plan(PlanError),
    /// The transaction does not compile to a message of its version.
    Compile(String),
    /// The message, the transaction, or a lookup table does not decode.
    Decode(String),
}

impl From<PlanError> for MessageError {
    fn from(error: PlanError) -> Self {
        Self::Plan(error)
    }
}

impl fmt::Display for MessageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Plan(error) => write!(f, "{error}"),
            Self::Compile(error) => write!(f, "the message does not compile: {error}"),
            Self::Decode(error) => write!(f, "the message does not decode: {error}"),
        }
    }
}

impl std::error::Error for MessageError {}

pub(crate) fn decode(error: impl core::fmt::Debug) -> MessageError {
    MessageError::Decode(format!("{error:?}"))
}
