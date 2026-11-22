use super::{
    check_after,
    conditions::Bound,
    events,
    flow::{Bindings, Steps, Which},
    landing_wait,
    progress::Progress,
    Flight, Outcomes,
};
use crate::{Service, ServiceError};
use sdp_intents_chain::Confirmed;
use serde_json::json;
use std::collections::BTreeMap;

/// The signatures of the last `sign` belong to the first step that is planned and unsigned, and to
/// each step that its transaction packs.
pub(super) fn record_signatures(progress: &mut Progress, names: &[String], signatures: Vec<String>) {
    if signatures.is_empty() {
        return;
    }

    let unsigned = names.iter().find_map(|name| {
        let planned = progress.steps.get(name.as_str())?.planned.as_ref()?;

        planned.signatures.is_empty().then(|| planned.step.clone())
    });
    let Some(step) = unsigned else { return };

    progress
        .steps
        .values_mut()
        .filter_map(|record| record.planned.as_mut())
        .filter(|planned| planned.step == step)
        .for_each(|planned| planned.signatures = signatures.clone());
}

/// The last step that is done, scanning from the end, so that a condition can turn false again,
/// such as a balance that a later step spends.
pub(super) async fn position(
    service: &Service,
    steps: &Steps,
    progress: &Progress,
    outcomes: &Outcomes,
) -> Result<Option<usize>, ServiceError> {
    let names = steps.names();

    for position in (0..names.len()).rev() {
        if step_done(service, steps, progress, position, outcomes).await? {
            return Ok(Some(position));
        }
    }

    Ok(None)
}

/// A step is done when its planned transaction landed, or when its `done` condition holds. Any spend
/// of the notes creates their nullifier accounts, so a `spent` condition alone does not prove that
/// this step landed.
pub(super) async fn step_done(
    service: &Service,
    steps: &Steps,
    progress: &Progress,
    position: usize,
    outcomes: &Outcomes,
) -> Result<bool, ServiceError> {
    let landed = steps.names().get(position).and_then(|name| outcomes.of(name)) == Some(true);

    if landed {
        return Ok(true);
    }

    let bound = match steps.condition(position, Which::Done) {
        Some(done) if !done.contains_key("spent") => Bound::new(done, &Bindings { progress })?,
        _ => return Ok(false),
    };

    match steps {
        Steps::Flow(flow) if bound.kind == "event" => {
            let key = format!("{}.done", steps.names().get(position).copied().unwrap_or_default());

            let found = events::search(service, flow, &bound, progress, outcomes.latest(), &key).await?;

            Ok(matches!(found, events::Search::Found(_)))
        }
        Steps::Single | Steps::Flow(_) => bound.holds(service).await,
    }
}

/// What the cluster says of each planned step's first signature, from one status read. The slots
/// come from that read, so the newest landed step is a fact of the chain and not of `progress`.
impl Outcomes {
    pub(super) async fn read(service: &Service, progress: &Progress) -> Result<Self, ServiceError> {
        let sent: Vec<(&String, solana_signature::Signature)> = progress
            .steps
            .iter()
            .filter_map(|(name, record)| Some((name, record.planned.as_ref()?.signatures.first()?)))
            .map(|(name, text)| {
                let signature =
                    text.parse().map_err(|_| ServiceError::invalid_request(format!("`{text}` is not a signature")))?;

                Ok((name, signature))
            })
            .collect::<Result<_, ServiceError>>()?;

        if sent.is_empty() {
            return Ok(Self(BTreeMap::new()));
        }

        let signatures: Vec<_> = sent.iter().map(|(_, signature)| *signature).collect();
        let confirmed = service.chain.confirmed(&signatures).await?;

        Ok(Self(
            sent.iter()
                .zip(confirmed)
                .filter_map(|((name, _), confirmed)| Some(((*name).clone(), confirmed?)))
                .collect(),
        ))
    }

    /// Whether the step's transaction landed, failed, or is unknown to the cluster.
    pub(super) fn of(&self, name: &str) -> Option<bool> {
        self.0.get(name).map(Confirmed::succeeded)
    }

    /// The newest step whose transaction landed and succeeded, which an event condition searches
    /// after.
    pub(super) fn latest(&self) -> Option<&Confirmed> {
        self.0.values().filter(|confirmed| confirmed.succeeded()).max_by_key(|confirmed| confirmed.slot())
    }
}

/// The state of a step's planned transaction.
pub(super) async fn in_flight(
    service: &Service,
    progress: &Progress,
    name: &str,
    outcomes: &Outcomes,
) -> Result<Flight, ServiceError> {
    let Some(planned) = progress.steps.get(name).and_then(|record| record.planned.as_ref()) else {
        return Ok(Flight::Idle);
    };
    if outcomes.of(name) == Some(false) {
        return Ok(Flight::Gone);
    }

    // A plan of instructions alone has no blockhash, so only the caller's signature tells whether
    // the transaction that it compiled landed.
    let Some(expires) = planned.expires else {
        return match planned.signatures.is_empty() {
            true => Err(ServiceError::refused(
                "signatureNeeded",
                format!("step `{name}` holds instructions that the caller compiled. Send the signature of that transaction."),
            )),
            false => Ok(Flight::Landing(json!({
                "kind": "wait",
                "step": name,
                "until": { "landed": planned.signatures },
                "message": format!("step `{name}` lands"),
                "checkAfter": check_after(),
            }))),
        };
    };

    let live = service.chain.block_height().await? <= expires.block_height;

    // Only the cluster's record of the signature proves that an expired step did not land. A `done`
    // condition that does not hold proves nothing: an indexer can lag, and a forester closes the
    // nullifier accounts.
    match (live, planned.signatures.is_empty()) {
        (true, true) => Ok(Flight::Pending(planned.step.clone())),
        (true, false) => Ok(Flight::Landing(landing_wait(name, planned, expires))),
        (false, false) => Ok(Flight::Gone),
        (false, true) => Err(ServiceError::refused(
            "signatureNeeded",
            format!(
                "step `{name}` expired, and without its signature the service cannot tell whether it landed. \
                 Send the signature, or start again."
            ),
        )),
    }
}
