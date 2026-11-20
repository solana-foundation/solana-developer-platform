//! The limits of DESIGN.md 4.9, which `sdp_intents_spec::limits` owns. The compiler checks each
//! one where it reads the JSON, so a finding points at the value, and then checks the written
//! document with the spec's check, which `publish` runs too.

pub use sdp_intents_spec::limits::*;

use crate::diagnostic::{Code, Diagnostic};
use crate::reader::Sink;
use crate::writer::Overflow;

/// The written document, or a finding for the field that a value did not fit.
pub fn written(bytes: Result<Vec<u8>, Overflow>, sink: &mut Sink) -> Option<Vec<u8>> {
    match bytes {
        Ok(bytes) => Some(bytes),
        Err(Overflow(field)) => {
            sink.push(Diagnostic::new(Code::LimitExceeded, "", format!("{field} does not fit the document")));
            None
        }
    }
}

/// A finding for a limit that the written document passes. The compile names most limits where it
/// reads the value, so this one names only what a place in the JSON missed.
pub fn check_spec(checked: Result<(), LimitError>, sink: &mut Sink) {
    match checked {
        Ok(()) => {}
        Err(LimitError::Exceeded(Exceeded { what, count, limit })) => check(sink, "", what, count, limit),
        Err(LimitError::Spec(error)) => {
            sink.push(Diagnostic::new(Code::Internal, "", format!("the compiled document does not parse: {error}")))
        }
    }
}

/// `value` as a `u8`, or a finding. A compile that narrows an index or a count goes through this
/// function, so no value is lost without a finding.
pub fn fit_u8(value: usize, pointer: &str, what: &str, sink: &mut Sink) -> Option<u8> {
    match u8::try_from(value) {
        Ok(value) => Some(value),
        Err(_) => {
            sink.push(
                Diagnostic::new(Code::LimitExceeded, pointer, format!("{value} {what}, and a table holds 255 at most"))
                    .help("an implementation that needs more than a limit uses a builder program"),
            );
            None
        }
    }
}

/// Adds a finding when `count` is over `limit`. `what` names the counted things, such as
/// `accounts`.
pub fn check(sink: &mut Sink, pointer: &str, what: &str, count: usize, limit: usize) {
    if count > limit {
        sink.push(
            Diagnostic::new(Code::LimitExceeded, pointer, format!("{count} {what}, and the limit is {limit}"))
                .help("an implementation that needs more than a limit uses a builder program"),
        );
    }
}
