use sdp_intents_spec::Address;

use crate::json::base58;
use crate::PlanError;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum VerifyError {
    Plan(PlanError),
    /// The `verify_intent` at this position has data or accounts that do not decode.
    BadVerifyIntent(usize),
    /// The segment of the `verify_intent` at this position ends past the transaction, or holds
    /// another `verify_intent`.
    BadSegment(usize),
    /// The `verify_intent` at this position states a bump that is not the canonical bump of a
    /// program address of its implementation.
    NonCanonicalBump(usize),
    /// A `verify_intent` names another fee payer than the transaction's.
    WrongFeePayer(usize),
    /// The `verify_intent` instructions name different rent payers.
    PayersDiffer,
    /// The `verify_intent` instructions name different expiries.
    ExpiriesDiffer,
    /// The `verify_intent` instructions name different flows, or steps that are not consecutive.
    FlowsDiffer,
    /// The `verify_intent` at this position holds a private intent with its private inputs
    /// blanked, and the caller knows no intent that blanks to it, so the message cannot be read.
    PrivateIntentUnknown(usize),
    /// The flow's intent goes onchain with the inputs that the step does not show blanked, and the
    /// caller knows no flow intent that blanks to it.
    FlowIntentUnknown(usize),
    /// The account is not the registry's version account of the document that the intent names.
    NotAVersion(Address),
}

impl From<PlanError> for VerifyError {
    fn from(error: PlanError) -> Self {
        Self::Plan(error)
    }
}

impl core::fmt::Display for VerifyError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::Plan(error) => write!(f, "{error}"),
            Self::BadVerifyIntent(position) => write!(f, "the verify_intent at {position} does not decode"),
            Self::BadSegment(position) => write!(f, "the segment of the verify_intent at {position} is not whole"),
            Self::NonCanonicalBump(position) => {
                write!(f, "the verify_intent at {position} states a bump that is not canonical")
            }
            Self::WrongFeePayer(position) => write!(f, "the verify_intent at {position} names another fee payer"),
            Self::PayersDiffer => f.write_str("the verify_intent instructions name different rent payers"),
            Self::ExpiriesDiffer => f.write_str("the verify_intent instructions name different expiries"),
            Self::FlowsDiffer => f.write_str("the verify_intent instructions name different flows"),
            Self::PrivateIntentUnknown(position) => write!(
                f,
                "the verify_intent at {position} holds a private intent, and the caller knows none that it blanks"
            ),
            Self::FlowIntentUnknown(position) => write!(
                f,
                "the verify_intent at {position} holds a blanked flow intent, and the caller knows none that it blanks"
            ),
            Self::NotAVersion(address) => write!(f, "{} is not the version account of its document", base58(address)),
        }
    }
}

impl std::error::Error for VerifyError {}
