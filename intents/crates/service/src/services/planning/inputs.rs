use sdp_intents_compiler::{Catalog, CompiledPlan};
use sdp_intents_planner::{FlowStep, IntentDocuments, Payers, PlanRequest, Witness};
use serde_json::Value;

use super::step::FlowRequest;
use crate::{
    nested::{CompiledWitness, NestedSteps},
    registry, ServiceError,
};

pub(super) struct Evidence {
    compiled: Vec<Vec<CompiledWitness>>,
    pub stated: Vec<Vec<Vec<u8>>>,
}

impl Evidence {
    pub fn compile(catalog: &Catalog, witnesses: &[Vec<Value>], steps: &NestedSteps) -> Result<Self, ServiceError> {
        let compiled = witnesses
            .iter()
            .enumerate()
            .map(|(index, witnesses)| {
                let steps = steps.witnesses.get(index).map(Vec::as_slice).unwrap_or_default();

                crate::nested::compile_witnesses(catalog, witnesses, steps)
            })
            .collect::<Result<Vec<_>, _>>()?;
        let stated = steps
            .stated
            .iter()
            .map(|steps| crate::nested::compile_steps(catalog, steps))
            .collect::<Result<Vec<_>, _>>()?;

        Ok(Self { compiled, stated })
    }

    pub fn witnesses(&self) -> Vec<Vec<Witness<'_>>> {
        self.compiled.iter().map(|witnesses| witnesses.iter().map(CompiledWitness::as_witness).collect()).collect()
    }
}

pub(super) struct PlannerInputs<'a, 'c> {
    pub compiled: &'a CompiledPlan<'c>,
    pub witnesses: &'a [Vec<Witness<'a>>],
    pub stated: &'a [Vec<Vec<u8>>],
    pub flow: Option<FlowStep<'a>>,
}

impl<'a> PlannerInputs<'a, '_> {
    pub fn request(&'a self) -> PlanRequest<'a> {
        let intents = self
            .compiled
            .intents
            .iter()
            .enumerate()
            .map(|(index, intent)| IntentDocuments {
                interface: &intent.interface.bytes,
                implementation: &intent.implementation.bytes,
                intent: &intent.bytes,
                witnesses: self.witnesses.get(index).map(Vec::as_slice).unwrap_or_default(),
                stated_steps: self.stated.get(index).map(Vec::as_slice).unwrap_or_default(),
            })
            .collect();

        PlanRequest {
            intents,
            payers: Payers { fee: &self.compiled.payers.fee, rent: &self.compiled.payers.rent },
            priority_fee_lamports: self.compiled.priority_fee_lamports,
            valid_for_seconds: self.compiled.valid_for_seconds,
            flow: self.flow,
            labels: self.compiled.labels,
        }
    }
}

pub(super) fn flow_step<'a>(
    flow: Option<FlowRequest<'_>>,
    compiled: Option<&'a CompiledPlan<'_>>,
    documents: &'a [registry::IntentDocuments],
) -> Result<Option<FlowStep<'a>>, ServiceError> {
    match (flow, compiled, documents) {
        (Some(flow), Some(compiled), [documents]) => match compiled.intents.as_slice() {
            [intent] => Ok(Some(FlowStep {
                interface: &documents.interface.bytes,
                implementation: &documents.implementation.bytes,
                intent: &intent.bytes,
                step: flow.step,
                recovery: flow.recovery,
            })),
            _ => Err(ServiceError::refused("flow", "a flow request holds one intent")),
        },
        (None, ..) => Ok(None),
        _ => Err(ServiceError::refused("flow", "a flow request holds one intent")),
    }
}
