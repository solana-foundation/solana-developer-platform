//! The landed outputs of each step whose transaction landed (`DESIGN.md`, 4.1). The service reads a
//! transaction once and keeps what it reported in `progress`. A transaction that the RPC does not
//! hold yet reads again on the next call.

use serde_json::{json, Map, Value};

use super::progress::Progress;
use super::Outcomes;
use crate::error::ServiceError;
use crate::landed::{landed, LandedRecord};
use crate::Service;

/// Reads each landed transaction that `progress` has no record of. Steps that one transaction packs
/// share it, and each gets its own intent's entry.
pub(super) async fn record(
    service: &Service,
    progress: &mut Progress,
    outcomes: &Outcomes,
    names: &[String],
) -> Result<(), ServiceError> {
    for name in names {
        let Some(record) = progress.steps.get(name) else { continue };
        let Some(planned) = record.planned.as_ref().filter(|_| record.landed.is_none()) else { continue };
        let Some(signature) = planned.signatures.first().cloned() else { continue };

        if outcomes.of(name) != Some(true) || planned.step.get("intents").is_none() {
            continue;
        }

        let step = planned.step.clone();
        let packed: Vec<String> = names
            .iter()
            .filter(|other| {
                progress
                    .steps
                    .get(other.as_str())
                    .and_then(|record| record.planned.as_ref())
                    .is_some_and(|other| other.step == step)
            })
            .cloned()
            .collect();
        let read = match landed(service, &step, &signature).await {
            Ok(Some(read)) => read,
            Ok(None) => continue,
            Err(error) => LandedRecord { signature, slot: 0, intents: Vec::new(), error: Some(error.message) },
        };
        let own = read.intents.len() == packed.len();

        for (position, packed_name) in packed.iter().enumerate() {
            let intents = match own {
                true => read.intents.get(position).cloned().into_iter().collect(),
                false => read.intents.clone(),
            };

            progress.step(packed_name).landed = Some(LandedRecord { intents, ..read.clone() });
        }
    }

    Ok(())
}

/// `{ "<step>": { "status": "landed", "slot", "intents" } }` for each step whose transaction landed:
/// `unreadable` when its outputs do not read, and `notFoundYet` for a step before `current` that the
/// caller sent and the RPC does not hold yet.
pub(super) fn json(progress: &Progress, names: &[String], current: usize) -> Value {
    let entries: Map<String, Value> = names
        .iter()
        .enumerate()
        .filter_map(|(position, name)| {
            let record = progress.steps.get(name)?;
            let sent = record.planned.as_ref().is_some_and(|planned| !planned.signatures.is_empty());
            let entry = match &record.landed {
                Some(LandedRecord { error: Some(error), .. }) => json!({ "status": "unreadable", "message": error }),
                Some(landed) => {
                    json!({ "status": "landed", "slot": landed.slot.to_string(), "intents": landed.intents })
                }
                None if sent && position < current => json!({ "status": "notFoundYet" }),
                None => return None,
            };

            Some((name.clone(), entry))
        })
        .collect();

    Value::Object(entries)
}

/// The newest landed step's transaction, which an event condition searches after.
pub(super) fn latest(progress: &Progress) -> Option<&LandedRecord> {
    progress
        .steps
        .values()
        .filter_map(|record| record.landed.as_ref())
        .filter(|record| record.error.is_none())
        .max_by_key(|record| record.slot)
}
