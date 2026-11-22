/// A failed RPC call, as text, so that every request that shares a fetch gets the same error.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChainError {
    Rpc(String),
    /// The RPC answer does not decode, or a transaction does not compile.
    Decode(String),
    /// The request spent its budget of RPC calls, so the call was not made.
    BudgetExceeded {
        limit: u64,
    },
}

impl From<solana_rpc_client_api::client_error::Error> for ChainError {
    fn from(error: solana_rpc_client_api::client_error::Error) -> Self {
        Self::Rpc(error.to_string())
    }
}

impl From<sdp_intents_client::ClientError> for ChainError {
    fn from(error: sdp_intents_client::ClientError) -> Self {
        Self::Decode(error.to_string())
    }
}

impl core::fmt::Display for ChainError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::Rpc(error) => write!(f, "the RPC call failed: {error}"),
            Self::Decode(error) => write!(f, "the RPC answer does not decode: {error}"),
            Self::BudgetExceeded { limit } => write!(f, "the request spent its budget of {limit} RPC calls"),
        }
    }
}

impl std::error::Error for ChainError {}
