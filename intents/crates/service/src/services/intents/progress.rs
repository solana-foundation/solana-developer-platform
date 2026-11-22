//! `progress`: the record of a flow that the chain cannot show (`DESIGN.md`, 4.19). The caller stores
//! the latest one and sends it back unchanged.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::ServiceError;
use crate::wallets::{Execution, Signer, Wallet};

pub const VERSION: u8 = 2;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Progress {
    pub v: u8,
    pub request: crate::requests::plan::PlanRequest,
    /// Exact ids, such as `solana.org/privacyRings.private.shield@1.0.0`, read when the flow started.
    pub pins: Vec<String>,
    #[serde(default)]
    pub steps: BTreeMap<String, StepRecord>,
    /// The caller asked to stop the flow. It stops once no planned step can still land.
    #[serde(default, skip_serializing_if = "core::ops::Not::not")]
    pub stopping: bool,
    /// How many steps had landed when the flow stopped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stopped: Option<usize>,
    /// The service resolves the authority from chain state on every request.
    #[serde(skip)]
    pub signer: Option<Signer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wallet: Option<Wallet>,
    #[serde(default)]
    pub execution: Execution,
    /// For each event condition, the newest signature that a search read and found nothing in, so
    /// that the next search stops there.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub searched: BTreeMap<String, String>,
    /// The outcome that ended the flow, once a search found it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<Value>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct StepRecord {
    #[serde(default, skip_serializing_if = "StepFacts::is_empty")]
    pub plan: StepFacts,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planned: Option<PlannedStep>,
    /// A bunker's text until its owner signs it. The step's transaction plans from the signature.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<TextStep>,
    /// What the step's transaction reported once it landed (`DESIGN.md`, 4.1).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub landed: Option<crate::landed::LandedRecord>,
}

/// A text that waits for its owner's signature, and the steps that one transaction packs with it.
pub struct UnsignedText {
    pub text: TextStep,
    pub steps: Vec<String>,
}

/// The text that a bunker's owner signs, and the bunker's call that runs it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextStep {
    pub step: Value,
    /// `crate::bunker::call_json`.
    pub call: Value,
    /// The Unix time after which the bunker refuses the text.
    pub expires_at: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepFacts {
    /// The accounts that the pool creates for the step's nullifiers, in base58, which a `spent`
    /// condition reads.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub nullifier_accounts: Vec<String>,
}

/// A step's transaction until it lands or expires. `continue` returns the same step meanwhile, so
/// that a second signature signs the same bytes.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedStep {
    pub step: Value,
    /// Absent for a plan of instructions alone, which the caller compiles.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires: Option<Expiry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub signatures: Vec<String>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Expiry {
    pub block_height: u64,
}

impl StepFacts {
    fn is_empty(&self) -> bool {
        self.nullifier_accounts.is_empty()
    }
}

impl Progress {
    #[cfg(test)]
    pub fn read(value: Option<&Value>) -> Result<Self, ServiceError> {
        let value = value.ok_or_else(|| ServiceError::invalid_request("the body holds `progress`"))?;
        let progress: Self = serde_json::from_value(value.clone())
            .map_err(|error| ServiceError::invalid_request(format!("`progress` does not parse: {error}")))?;

        progress.validate()?;

        Ok(progress)
    }

    pub fn validate(&self) -> Result<(), ServiceError> {
        if self.v != VERSION {
            return Err(ServiceError::invalid_request(format!("`progress` is version {}, not {VERSION}", self.v)));
        }

        Ok(())
    }

    /// The exact id that the flow pinned for `id`, such as `solana.org/privacyRings.private.shield`.
    pub fn pinned(&self, id: &str) -> Option<&str> {
        self.pins.iter().map(String::as_str).find(|pin| pin.split_once('@').is_some_and(|(pinned, _)| pinned == id))
    }

    /// How many steps after `names[current]` its planned transaction packs.
    pub fn packed_after(&self, names: &[String], current: usize) -> usize {
        let planned = |name: &String| self.steps.get(name.as_str()).and_then(|record| record.planned.as_ref());
        let Some(first) = names.get(current).and_then(planned) else { return 0 };

        names
            .iter()
            .skip(current.saturating_add(1))
            .take_while(|name| planned(name).is_some_and(|other| other.step == first.step))
            .count()
    }

    /// Forgets the step's planned transaction, for each step that it packs.
    pub fn clear_planned(&mut self, name: &str) {
        let Some(step) =
            self.steps.get(name).and_then(|record| record.planned.as_ref()).map(|planned| planned.step.clone())
        else {
            return;
        };

        self.steps
            .values_mut()
            .filter(|record| record.planned.as_ref().is_some_and(|planned| planned.step == step))
            .for_each(|record| record.planned = None);
    }

    /// The text that the owner of the step's bunker has not signed yet, and the steps that share it.
    pub fn unsigned_text(&self, name: &str) -> Option<UnsignedText> {
        let text = self.steps.get(name)?.text.clone()?;
        let steps = self
            .steps
            .iter()
            .filter(|(_, record)| record.text.as_ref() == Some(&text))
            .map(|(other, _)| other.clone())
            .collect();

        Some(UnsignedText { text, steps })
    }

    /// Whether some step's text waits for its owner's signature, so that the last `sign` signed text.
    pub fn awaits_text(&self) -> bool {
        self.steps.values().any(|record| record.text.is_some())
    }

    pub fn step(&mut self, name: &str) -> &mut StepRecord {
        self.steps.entry(name.to_owned()).or_default()
    }

    pub fn json(&self) -> Result<Value, ServiceError> {
        serde_json::to_value(self).map_err(ServiceError::from)
    }
}
