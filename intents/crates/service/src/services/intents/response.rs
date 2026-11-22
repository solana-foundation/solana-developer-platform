use super::{
    conditions::Bound,
    flow::{Bindings, Steps, Which},
    landed,
    progress::{Expiry, PlannedStep, Progress},
    StepList,
};
use crate::ServiceError;
use sdp_intents_planner::ShieldedCall;
use serde_json::{json, Value};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
const CHECK_AFTER: Duration = Duration::from_secs(2);

impl<'n> StepList<'n> {
    pub(super) fn new(progress: &Progress, names: &'n [String], current: usize) -> Self {
        let through = current.saturating_add(progress.packed_after(names, current));

        Self { names, current, through, stopped: false }
    }

    pub(super) fn stopped(names: &'n [String], current: usize) -> Self {
        Self { names, current, through: current, stopped: true }
    }

    /// Each step's name and state, so a caller can show the flow as a wizard.
    pub(super) fn json(&self) -> Value {
        let state = |position: usize| match position {
            _ if position < self.current => "done",
            _ if self.stopped => "stopped",
            _ if position <= self.through => "current",
            _ => "pending",
        };

        self.names
            .iter()
            .enumerate()
            .map(|(position, name)| json!({ "name": name, "state": state(position) }))
            .collect()
    }

    /// After the last step lands, or a stopped flow's recovery, the request is done, so the caller
    /// need not call `continue`.
    pub(super) fn then(&self) -> &'static str {
        match self.stopped || self.through.saturating_add(1) >= self.names.len() {
            true => "done",
            false => "continue",
        }
    }
}

/// A bunker's text as a step of a `sign`: the wallet signs the text, not a transaction, and the
/// caller sends its signature back in `continue`.
pub(super) fn text_step(text: Value, names: &[String]) -> Value {
    let name = names.first().cloned().unwrap_or_default();
    let packed = (names.len() > 1).then(|| ("steps".to_owned(), json!(names)));
    let named = [("name".to_owned(), Value::from(name)), ("signs".to_owned(), Value::from("text"))];
    let fields = match text {
        Value::Object(fields) => fields,
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) | Value::Array(_) => serde_json::Map::new(),
    };

    Value::Object(named.into_iter().chain(packed).chain(fields).collect())
}

pub(super) fn now_seconds() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_secs())
}

/// Asks the caller to have its wallet build `spend`, and to call `continue` with what it built.
pub(super) fn build(name: &str, spend: &ShieldedCall) -> Value {
    json!({ "kind": "build", "step": name, "spend": crate::shielded::spend_json(spend) })
}

/// A plan as a step of a `sign`: its own fields, without the plan's envelope, which `progress`
/// already holds. The fields that a caller reads come first. A plan of several steps lists them.
pub(super) fn sign_step(plan: Value, names: &[String]) -> Value {
    let Value::Object(mut fields) = plan else {
        return plan;
    };

    ["spec", "kind", "request"].iter().for_each(|key| {
        fields.shift_remove(*key);
    });

    let read_first: Vec<(String, Value)> =
        ["message", "transaction"].iter().filter_map(|key| fields.shift_remove_entry(*key)).collect();
    let name = names.first().cloned().unwrap_or_default();
    let packed = (names.len() > 1).then(|| ("steps".to_owned(), json!(names)));
    let named = [("name".to_owned(), Value::from(name)), ("signs".to_owned(), Value::from("transaction"))];

    Value::Object(named.into_iter().chain(packed).chain(read_first).chain(fields).collect())
}

pub(super) fn sign(step: Value) -> Value {
    json!({ "kind": "sign", "land": "inOrder", "steps": [step] })
}

pub(super) fn wait(name: &str, bound: &Bound) -> Value {
    json!({
        "kind": "wait",
        "step": name,
        "until": bound.json(),
        "message": bound.message.clone().unwrap_or_else(|| format!("step `{name}` waits for its condition")),
        "checkAfter": check_after(),
    })
}

pub(super) fn landing_wait(name: &str, planned: &PlannedStep, expires: Expiry) -> Value {
    json!({
        "kind": "wait",
        "step": name,
        "until": { "landed": planned.signatures, "expires": { "blockHeight": expires.block_height.to_string() } },
        "message": format!("step `{name}` lands, or expires at block height {}", expires.block_height),
        "checkAfter": check_after(),
    })
}

pub(super) fn done(steps: &Steps, progress: &Progress) -> Value {
    let last = steps.names().len().saturating_sub(1);
    let message = steps
        .condition(last, Which::Done)
        .and_then(|done| done.get("message"))
        .and_then(Value::as_str)
        .map(|template| Bindings { progress }.render(template))
        .unwrap_or_else(|| "every step landed".to_owned());

    json!({ "kind": "done", "message": message })
}

/// A `sign` says whether the caller calls `continue` after its transactions land. `next` comes first
/// and `progress` last, because the caller reads `next` and only sends `progress` back.
pub(super) fn answer(progress: &Progress, list: &StepList<'_>, mut next: Value) -> Result<Value, ServiceError> {
    let pending_until = progress
        .steps
        .values()
        .filter_map(|record| record.planned.as_ref()?.expires)
        .map(|expires| expires.block_height)
        .max();

    if let Some(sign) = next.as_object_mut().filter(|next| next.get("kind").and_then(Value::as_str) == Some("sign")) {
        let first_step = sign.get("steps").and_then(Value::as_array).and_then(|steps| steps.first());
        let signs_text = first_step.and_then(|step| step.get("signs")).and_then(Value::as_str) == Some("text");
        let then = if signs_text { "continue" } else { list.then() };
        sign.insert("then".to_owned(), Value::from(then));
    }

    Ok(json!({
        "next": next,
        "steps": list.json(),
        "landed": landed::json(progress, list.names, list.current),
        "transactions": progress.steps.iter().filter_map(|(step, record)| {
            let planned = record.planned.as_ref()?;
            let signature = planned.signatures.first()?;
            Some(json!({ "step": step, "signature": signature }))
        }).collect::<Vec<_>>(),
        "pendingUntil": pending_until.map(|block_height| json!({ "blockHeight": block_height.to_string() })),
        "progress": progress.json()?,
    }))
}

pub(super) fn check_after() -> String {
    let now = SystemTime::now();

    iso_time(now.checked_add(CHECK_AFTER).unwrap_or(now))
}

/// `2026-11-14T20:00:00Z`.
pub(super) fn iso_time(time: SystemTime) -> String {
    sdp_intents_planner::utc_time(time.duration_since(UNIX_EPOCH).map_or(0, |since| since.as_secs()))
}
