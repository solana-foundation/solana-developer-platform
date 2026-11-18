use core::fmt;

use sdp_intents_spec::{Address, SpecError};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RenderError {
    Spec(SpecError),
    BadTemplate,
    UnsafeText,
    /// A value names an account that the caller did not load.
    Unresolved,
    NotAMint(Address),
    FlowRecipe,
    /// An intent output has no witness message.
    NoWitness,
    /// A stated intent does not bind to its documents.
    Engine(sdp_intents_engine::EngineError),
}

impl From<sdp_intents_engine::EngineError> for RenderError {
    fn from(error: sdp_intents_engine::EngineError) -> Self {
        Self::Engine(error)
    }
}

impl From<SpecError> for RenderError {
    fn from(error: SpecError) -> Self {
        Self::Spec(error)
    }
}

impl fmt::Display for RenderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Spec(error) => write!(f, "{error}"),
            Self::BadTemplate => f.write_str("a template does not parse"),
            Self::UnsafeText => f.write_str("the message holds text that is not printable ASCII"),
            Self::Unresolved => f.write_str("a value names an account that is not loaded"),
            Self::NotAMint(address) => write!(f, "{} is not a mint", crate::base58(address)),
            Self::FlowRecipe => f.write_str("a flow recipe has no message of its own"),
            Self::NoWitness => f.write_str("an intent output has no witness"),
            Self::Engine(error) => write!(f, "{error}"),
        }
    }
}
