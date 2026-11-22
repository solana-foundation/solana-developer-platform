//! Each refusal as JSON: `{ "error": { "code", "message", "details" } }`. The code is stable, and
//! the message is for people.

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value};

use sdp_intents_chain::ChainError;
use sdp_intents_client::{ClientError, MessageError};
use sdp_intents_compiler::diagnostic::Report;
use sdp_intents_planner::{PlanError, VerifyError};

#[derive(Debug)]
pub struct ServiceError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
    pub details: Value,
}

impl ServiceError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self { status, code, message: message.into(), details: Value::Null }
    }

    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "invalidRequest", message)
    }

    /// The request names something that the registry refuses, such as a removed version.
    pub fn refused(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNPROCESSABLE_ENTITY, code, message)
    }

    pub fn not_found(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, code, message)
    }

    pub(crate) fn confirmed_read(signature: &str, error: impl core::fmt::Display) -> Self {
        Self {
            details: json!({ "signature": signature, "confirmed": true }),
            ..Self::new(
                StatusCode::BAD_GATEWAY,
                "confirmedRead",
                format!("The transaction confirmed, but its account refresh failed: {error}"),
            )
        }
    }

    /// A registry document that does not read, such as one of a kind that the service does not know.
    pub fn bad_document(error: impl core::fmt::Display) -> Self {
        Self::refused("badDocument", error.to_string())
    }

    /// Each finding of the compiler, rendered against the request.
    pub fn compile(report: &Report, text: &str) -> Self {
        let findings: Vec<Value> = report
            .diagnostics
            .iter()
            .map(|finding| json!({ "pointer": finding.pointer, "message": finding.message, "help": finding.help }))
            .collect();

        Self {
            details: json!({ "findings": findings, "rendered": report.render("request", text) }),
            ..Self::refused("invalidIntent", "the request does not compile against the registry's documents")
        }
    }
}

impl From<ChainError> for ServiceError {
    fn from(error: ChainError) -> Self {
        match error {
            ChainError::BudgetExceeded { .. } => Self::refused("rpcBudget", error.to_string()),
            ChainError::Rpc(_) | ChainError::Decode(_) => Self::new(StatusCode::BAD_GATEWAY, "rpc", error.to_string()),
        }
    }
}

/// A failed simulation also gives the program logs, which name the instruction and the reason.
/// The code of a plan over a transaction's or a message's limit. A flow then packs fewer steps.
pub const DOES_NOT_FIT: &str = "doesNotFit";

impl From<PlanError> for ServiceError {
    fn from(error: PlanError) -> Self {
        match &error {
            PlanError::Simulation { logs, .. } => {
                Self { details: json!({ "logs": logs }), ..Self::refused("plan", error.to_string()) }
            }
            PlanError::DoesNotFit { .. } | PlanError::MessageTooLong { .. } => {
                Self::refused(DOES_NOT_FIT, error.to_string())
            }
            PlanError::Engine(_)
            | PlanError::Spec(_)
            | PlanError::Refused { .. }
            | PlanError::NoBuilderResult
            | PlanError::BadClock
            | PlanError::NotTheFlowStep(_)
            | PlanError::NoScratch
            | PlanError::TooManyRounds
            | PlanError::RemoteRecipe
            | PlanError::RemoteOutput(_)
            | PlanError::RemoteNeedsAssertions
            | PlanError::ShieldedNote
            | PlanError::ShieldedSpend
            | PlanError::ShieldedCircuit
            | PlanError::ShieldedNotAlone
            | PlanError::FlowRecipe
            | PlanError::NoWitness
            | PlanError::WitnessDiffers
            | PlanError::WitnessRecipe
            | PlanError::NestedIntent
            | PlanError::StatedRecipe
            | PlanError::NotAVersion(_)
            | PlanError::WitnessCount { .. }
            | PlanError::RemoteTransaction(_)
            | PlanError::RemoteAnswerKind
            | PlanError::FrozenUnused
            | PlanError::ProviderSigner(_)
            | PlanError::OutOfOrder
            | PlanError::Unavailable(_)
            | PlanError::CheckFailed(_)
            | PlanError::ClustersDiffer
            | PlanError::NotAnOrganization(_)
            | PlanError::NotABook(_)
            | PlanError::NotTheSignersBook(_)
            | PlanError::UnknownSigner(_)
            | PlanError::NoAccounts
            | PlanError::NoUnits
            | PlanError::BadTemplate
            | PlanError::UnsafeText
            | PlanError::Unresolved
            | PlanError::NotAMint(_)
            | PlanError::CannotProject(_)
            | PlanError::NoIntents
            | PlanError::NoInstructions
            | PlanError::NoRegistryAddress
            | PlanError::NoMemoryAddress
            | PlanError::Guard(_)
            | PlanError::ReadInterface
            | PlanError::NotARead
            | PlanError::ReadBuilt
            | PlanError::ReadOutput(_)
            | PlanError::ReadTrailing
            | PlanError::NoFunder => Self::refused("plan", error.to_string()),
        }
    }
}

impl From<VerifyError> for ServiceError {
    fn from(error: VerifyError) -> Self {
        Self::refused("verify", error.to_string())
    }
}

impl From<ClientError> for ServiceError {
    fn from(error: ClientError) -> Self {
        match error {
            ClientError::Plan(error) => error.into(),
            ClientError::Verify(error) => error.into(),
            ClientError::Rpc(error) => Self::new(StatusCode::BAD_GATEWAY, "rpc", error.to_string()),
            ClientError::Decode(message) | ClientError::Compile(message) => Self::invalid_request(message),
            ClientError::Remote(message) => Self::new(StatusCode::BAD_GATEWAY, "remote", message),
            ClientError::MissingSigner(address) => {
                Self::refused("missingSigner", format!("no local wallet holds the key of {address}"))
            }
            ClientError::Relay(message) => Self::refused("relay", message),
        }
    }
}

impl From<MessageError> for ServiceError {
    fn from(error: MessageError) -> Self {
        ClientError::from(error).into()
    }
}

impl From<serde_json::Error> for ServiceError {
    fn from(error: serde_json::Error) -> Self {
        Self::invalid_request(format!("the body is not JSON: {error}"))
    }
}

impl IntoResponse for ServiceError {
    fn into_response(self) -> Response {
        let body = json!({ "error": { "code": self.code, "message": self.message, "details": self.details } });

        let mut response = (self.status, Json(body)).into_response();
        response.extensions_mut().insert(crate::http::ErrorCode(self.code));

        response
    }
}
