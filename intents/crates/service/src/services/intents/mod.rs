//! Intent execution, chain outcomes, and client-held progress.
mod conditions;
mod entry;
mod events;
mod execution;
mod flow;
mod guarantees;
mod landed;
mod outcomes;
mod planning;
pub(crate) mod progress;
mod response;
mod stop;
#[cfg(test)]
mod tests;
mod versions;

use crate::requests::plan::PlanRequest;
use sdp_intents_chain::Confirmed;
use sdp_intents_planner::RemoteAnswer;
use serde_json::Value;
use std::collections::BTreeMap;

pub(crate) use entry::{resume, start};
use execution::advance;
use outcomes::{in_flight, position, record_signatures};
use planning::{plan_intent, plan_target, signed_text};
#[cfg(test)]
use response::iso_time;
use response::{answer, build, check_after, done, landing_wait, now_seconds, sign, sign_step, text_step, wait};
#[cfg(test)]
use versions::check_step_tiers;
use versions::{deprecation_warnings, pins, steps};

/// What one call adds to the flow.
struct Advance {
    signatures: Vec<String>,
    built: Option<Built>,
    tamper: bool,
    /// The caller stops the flow, and the service plans the recovery of the last step that landed.
    stop: bool,
}

/// A shielded spend that the caller's wallet built: its pool instructions, which the planner checks
/// as a remote recipe's, and the accounts that the pool creates for its nullifiers. The caller can
/// lie only about its own flow: false nullifier accounts make a `spent` condition wrong for it.
struct Built {
    answer: RemoteAnswer,
    nullifier_accounts: Vec<String>,
}

/// The names of the request's steps, the position of the first step that is not done, and the last
/// step that its transaction packs.
struct StepList<'n> {
    names: &'n [String],
    current: usize,
    through: usize,
    /// The caller stopped the flow, so no step at or after `current` runs.
    stopped: bool,
}

struct Outcomes(BTreeMap<String, Confirmed>);

enum Flight {
    /// Nothing is planned.
    Idle,
    /// Planned and unexpired, with no signature known: the caller gets the same step again.
    Pending(Value),
    /// Signed and unexpired: the caller waits until it lands or expires.
    Landing(Value),
    /// Failed, or expired with a signature that the cluster does not hold: the step plans again.
    Gone,
}

/// What one plan of a request is: its plan request, and for a flow, the flow's own request and
/// the plan's place in it. `names` are the steps that the plan packs, from `position`.
struct PlanTarget<'n> {
    request: PlanRequest,
    outer: Option<PlanRequest>,
    position: u8,
    recovery: bool,
    names: &'n [String],
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum IndexKind {
    Interface,
    Implementation,
}

/// An exact version, such as `solana.org/privacyRings.private.shield@1.0.0`, its index entry's tier, and
/// the index's deprecation.
struct Pin {
    kind: IndexKind,
    id: String,
    tier: u8,
    deprecation: Option<sdp_intents_registry_client::Deprecation>,
}
