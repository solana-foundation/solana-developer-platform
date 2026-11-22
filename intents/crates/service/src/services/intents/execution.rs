use super::{
    answer,
    conditions::Bound,
    done,
    flow::{Bindings, FlowStep, Steps, Which},
    in_flight, now_seconds, plan_intent, plan_target, position,
    progress::Progress,
    record_signatures, sign, signed_text, steps, wait, Advance, Flight, Outcomes, StepList,
};
use super::{events, landed, stop};
use crate::{error::DOES_NOT_FIT, registry::IndexKey, wallets::Execution, Service, ServiceError};
use sdp_intents_compiler::IdRange;
use serde_json::Value;

pub(super) async fn advance(service: &Service, mut progress: Progress, call: Advance) -> Result<Value, ServiceError> {
    let steps = steps(service, &progress).await?;
    let names: Vec<String> = steps.names().into_iter().map(str::to_owned).collect();
    let recording: Vec<String> =
        names.iter().cloned().chain(names.iter().map(|name| stop::recovery_name(name))).collect();
    let (text_signature, signatures) = match progress.awaits_text() {
        true => (call.signatures.into_iter().next(), Vec::new()),
        false => (None, call.signatures),
    };
    record_signatures(&mut progress, &recording, signatures);

    let outcomes = Outcomes::read(service, &progress).await?;
    landed::record(service, &mut progress, &outcomes, &recording).await?;
    let current = match position(service, &steps, &progress, &outcomes).await? {
        Some(last) => last.saturating_add(1),
        None => 0,
    };
    let stopped = progress.stopping || call.stop;

    if stopped {
        let at = stop::Stopping { steps: &steps, names: &names, current, outcomes: &outcomes };

        return stop::advance(service, progress, at, call.built, call.tamper).await;
    }

    let list = |progress: &Progress| StepList::new(progress, &names, current);

    let Some(name) = names.get(current) else {
        let next = completion(service, &steps, &mut progress, &outcomes).await?;

        return answer(&progress, &list(&progress), next);
    };

    match authorization(service, &mut progress, name, text_signature).await? {
        Authorization::Next(next) => return answer(&progress, &list(&progress), next),
        Authorization::Submitted => {
            let call = Advance { signatures: Vec::new(), built: None, tamper: call.tamper, stop: false };

            return Box::pin(advance(service, progress, call)).await;
        }
        Authorization::Absent => {}
    }

    match in_flight(service, &progress, name, &outcomes).await? {
        Flight::Pending(step) => return answer(&progress, &list(&progress), sign(step)),
        Flight::Landing(until) => return answer(&progress, &list(&progress), until),
        Flight::Gone => progress.clear_planned(name),
        Flight::Idle => {}
    }

    let step = StepRun { service, steps: &steps, outcomes: &outcomes, current };
    if let Some(waiting) = step.wait_for_ready(&mut progress, name).await? {
        return answer(&progress, &list(&progress), waiting);
    }

    let next = step.plan(&mut progress, &names, call.built, call.tamper).await?;

    answer(&progress, &list(&progress), next)
}

enum Authorization {
    Next(Value),
    Submitted,
    Absent,
}

async fn authorization(
    service: &Service,
    progress: &mut Progress,
    name: &str,
    signature: Option<String>,
) -> Result<Authorization, ServiceError> {
    let Some(unsigned) = progress.unsigned_text(name) else { return Ok(Authorization::Absent) };

    match signature {
        Some(signature) => {
            let step = signed_text(service, progress, unsigned, &signature).await?;

            Ok(match progress.execution {
                Execution::Wallet => Authorization::Next(sign(step)),
                Execution::Relay { .. } => Authorization::Submitted,
            })
        }
        None if now_seconds() <= unsigned.text.expires_at => Ok(Authorization::Next(sign(unsigned.text.step))),
        None => {
            unsigned.steps.iter().for_each(|step| progress.step(step).text = None);

            Ok(Authorization::Absent)
        }
    }
}

pub(super) async fn completion(
    service: &Service,
    steps: &Steps,
    progress: &mut Progress,
    outcomes: &Outcomes,
) -> Result<Value, ServiceError> {
    match steps {
        Steps::Flow(flow) if !flow.outcomes.is_empty() => {
            let last = steps.names().last().copied().unwrap_or_default();

            events::outcome(service, flow, progress, outcomes.latest(), last).await
        }
        Steps::Single | Steps::Flow(_) => Ok(done(steps, progress)),
    }
}

/// How many steps from `current` share one transaction: each later step joins while its bytes do
/// not depend on the earlier ones (`Steps::joins_earlier`), and every step's recipe is static or a
/// program, which the planner builds on the state that the earlier segments leave. A remote
/// endpoint or a shielded spend reads the chain without them.
pub(super) async fn pack_len(
    service: &Service,
    steps: &Steps,
    progress: &Progress,
    current: usize,
) -> Result<usize, ServiceError> {
    let Steps::Flow(flow) = steps else { return Ok(1) };
    let mut len = 0usize;

    for (position, step) in flow.steps.iter().enumerate().skip(current) {
        let joins = position == current || steps.joins_earlier(position);

        if !joins || !builds_on_earlier(service, progress, step).await? {
            break;
        }

        len = len.saturating_add(1);
    }

    Ok(len.max(1))
}

pub(super) async fn builds_on_earlier(
    service: &Service,
    progress: &Progress,
    step: &FlowStep,
) -> Result<bool, ServiceError> {
    let Some(range) = step.intent.implementation.as_deref() else { return Ok(false) };
    let id = range.split_once('@').map_or(range, |(id, _)| id);
    let Some(exact) = progress.pinned(id) else { return Ok(false) };
    let pinned = IdRange::parse(exact).map_err(ServiceError::invalid_request)?;
    let published =
        crate::resources::version(&service.chain, IndexKey::implementation(&pinned.id), pinned.lowest).await?;

    Ok(matches!(published.pointer("/document/recipe/kind").and_then(Value::as_str), Some("static" | "program")))
}

/// The steps that a pack would hold, from `current`.
struct PackStart<'n> {
    current: usize,
    names: &'n [String],
    len: usize,
}

/// The `sign` of the most steps from `current` that fit one transaction, down to one step.
async fn plan_pack(
    service: &Service,
    progress: &mut Progress,
    steps: &Steps,
    start: PackStart<'_>,
    tamper: bool,
) -> Result<Value, ServiceError> {
    for len in (1..=start.len).rev() {
        let names = start
            .names
            .get(start.current..start.current.saturating_add(len))
            .ok_or_else(|| ServiceError::refused("flow", "no such step"))?;
        let target = plan_target(steps, progress, start.current, names)?;

        match plan_intent(service, progress, target, None, tamper).await {
            Err(error) if error.code == DOES_NOT_FIT && len > 1 => continue,
            planned => return planned,
        }
    }

    Err(ServiceError::refused("flow", "no step to plan"))
}

struct StepRun<'a> {
    service: &'a Service,
    steps: &'a Steps,
    outcomes: &'a Outcomes,
    current: usize,
}

impl StepRun<'_> {
    async fn wait_for_ready(&self, progress: &mut Progress, name: &str) -> Result<Option<Value>, ServiceError> {
        if let Some(ready) = self.steps.condition(self.current, Which::Ready) {
            let bound = Bound::new(ready, &Bindings { progress })?;
            let holds = match self.steps {
                Steps::Flow(flow) if bound.kind == "event" => {
                    let key = format!("{name}.ready");

                    events::holds(self.service, flow, &bound, progress, self.outcomes.latest(), &key).await?
                }
                Steps::Single | Steps::Flow(_) => bound.holds(self.service).await?,
            };

            if !holds {
                return Ok(Some(wait(name, &bound)));
            }
        }

        Ok(None)
    }

    async fn plan(
        &self,
        progress: &mut Progress,
        names: &[String],
        built: Option<super::Built>,
        tamper: bool,
    ) -> Result<Value, ServiceError> {
        let next = match pack_len(self.service, self.steps, progress, self.current).await? {
            1 => {
                let only = names
                    .get(self.current..=self.current)
                    .ok_or_else(|| ServiceError::refused("flow", "no such step"))?;
                let target = plan_target(self.steps, progress, self.current, only)?;

                plan_intent(self.service, progress, target, built, tamper).await?
            }
            len => {
                plan_pack(self.service, progress, self.steps, PackStart { current: self.current, names, len }, tamper)
                    .await?
            }
        };
        Ok(next)
    }
}
