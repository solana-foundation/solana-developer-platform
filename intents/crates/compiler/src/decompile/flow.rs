//! A flow recipe's steps and conditions, as `implementation/flow.rs` reads them.

use sdp_intents_spec::wire::{ConditionV1, DocumentRefV1, OutcomeV1, StepInputV1, StepV1};
use sdp_intents_spec::{ConditionKind, EventCondition, SpecError, StepValue, Submitter, ValueRef, ValueSource};
use serde_json::{Map, Value};

use super::implementation::{caret, Document};
use super::json::{object, sparse_object, utf8};
use super::{document_name, DecompileError};
use crate::implementation::SUBMITTERS;

impl Document<'_, '_> {
    pub(super) fn flow_recipe(&self) -> Result<Value, DecompileError> {
        let steps = self.view.steps()?;
        let names: Vec<&str> = steps.iter().map(|step| self.text(step)).collect::<Result<_, _>>()?;
        let steps: Vec<Value> = steps.iter().map(|step| self.step(step, &names)).collect::<Result<_, _>>()?;
        let outcomes: Map<String, Value> =
            self.view.outcomes()?.iter().map(|outcome| self.outcome(outcome, &names)).collect::<Result<_, _>>()?;

        Ok(sparse_object([
            ("kind", Some(Value::from("flow"))),
            ("steps", Some(Value::Array(steps))),
            ("outcomes", (!outcomes.is_empty()).then_some(Value::Object(outcomes))),
        ]))
    }

    /// `{ <condition>, "message"?: …, "outputs"?: { "<landed output>": "{event.<path>}" } }`.
    fn outcome(&self, outcome: &OutcomeV1, steps: &[&str]) -> Result<(String, Value), DecompileError> {
        let name = utf8(self.view.text(outcome.name)?)?.to_owned();
        let condition = self.condition(outcome.condition, steps)?.ok_or(DecompileError::Spec(SpecError::BadIndex))?;
        let outputs: Map<String, Value> = self
            .view
            .outcome_outputs(outcome)?
            .iter()
            .map(|output| {
                let landed = self.names.landed.get(usize::from(output.output)).ok_or(SpecError::BadIndex)?;
                let path = utf8(self.view.text(output.path)?)?;

                Ok((landed.clone(), Value::from(format!("{{event.{path}}}"))))
            })
            .collect::<Result<_, DecompileError>>()?;
        let mut entry = match condition {
            Value::Object(entry) => entry,
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) | Value::Array(_) => Map::new(),
        };

        if !outputs.is_empty() {
            entry.insert("outputs".to_owned(), Value::Object(outputs));
        }

        Ok((name, Value::Object(entry)))
    }

    fn step(&self, step: &StepV1, names: &[&str]) -> Result<Value, DecompileError> {
        let intent = self.step_intent(&step.interface, &step.implementation, self.view.step_inputs(step)?)?;
        let recover = (!step.recover.is_empty())
            .then(|| self.step_intent(&step.recover, &step.recover_implementation, self.view.recover_inputs(step)?))
            .transpose()?;
        let submitter = Submitter::try_from(step.submitter)?;
        let submitter = SUBMITTERS.iter().find(|(_, known)| *known == submitter).map(|(name, _)| Value::from(*name));

        Ok(sparse_object([
            ("name", Some(Value::from(self.text(step)?))),
            ("intent", Some(intent)),
            ("ready", self.condition(step.ready, names)?),
            ("done", self.condition(step.done, names)?),
            ("recover", recover),
            ("submitter", submitter),
        ]))
    }

    fn step_intent(
        &self,
        interface: &DocumentRefV1,
        implementation: &DocumentRefV1,
        inputs: &[StepInputV1],
    ) -> Result<Value, DecompileError> {
        let values: Map<String, Value> = inputs
            .iter()
            .filter(|input| input.value.source != u8::from(ValueSource::None))
            .map(|input| {
                let name = utf8(self.view.text(input.name)?)?.to_owned();

                Ok((name, Value::from(self.names.reference(ValueRef::try_from(input.value)?)?)))
            })
            .collect::<Result<_, DecompileError>>()?;
        let pinned = (!implementation.is_empty()).then(|| self.range(implementation)).transpose()?;

        Ok(sparse_object([
            ("interface", Some(Value::from(self.range(interface)?))),
            ("implementation", pinned.map(Value::from)),
            ("inputs", Some(Value::Object(values))),
        ]))
    }

    /// `solana.org/private.shield@^1`.
    fn range(&self, document: &DocumentRefV1) -> Result<String, DecompileError> {
        let id = document_name(&document.id, self.view.text(document.name)?, self.organizations)?;

        Ok(format!("{id}@^{}", caret(document.id.version)))
    }

    fn condition(&self, index: u8, steps: &[&str]) -> Result<Option<Value>, DecompileError> {
        let Some(condition) = self.view.condition(index)? else {
            return Ok(None);
        };
        let message = self.view.condition_message(condition)?;
        let message = (!message.is_empty()).then(|| self.names.template(message)).transpose()?;
        let (key, body) = self.condition_body(condition, steps)?;

        Ok(Some(sparse_object([(key, Some(body)), ("message", message.map(Value::from))])))
    }

    fn condition_body(&self, condition: &ConditionV1, steps: &[&str]) -> Result<(&'static str, Value), DecompileError> {
        let [first, second, third] = condition.args.map(ValueRef::try_from);
        let reference = |value: Result<ValueRef, _>| -> Result<Value, DecompileError> {
            Ok(Value::from(self.names.reference(value?)?))
        };

        Ok(match ConditionKind::try_from(condition.kind)? {
            ConditionKind::Exists | ConditionKind::Absent => (
                "exists",
                object([
                    ("account", reference(first)?),
                    ("exists", Value::Bool(condition.kind == u8::from(ConditionKind::Exists))),
                ]),
            ),
            kind @ (ConditionKind::Balance | ConditionKind::PrivateBalance) => (
                if kind == ConditionKind::Balance { "balance" } else { "privateBalance" },
                object([("owner", reference(first)?), ("mint", reference(second)?), ("min", reference(third)?)]),
            ),
            ConditionKind::Event => {
                let event = EventCondition::from_args(condition.args)?;
                let filters: Map<String, Value> = self
                    .view
                    .event_filters(event.filters)?
                    .iter()
                    .map(|filter| {
                        let path = utf8(self.view.text(filter.path)?)?.to_owned();

                        Ok((path, Value::from(self.names.reference(ValueRef::try_from(filter.value)?)?)))
                    })
                    .collect::<Result<_, DecompileError>>()?;

                (
                    "event",
                    object([("name", Value::from(self.event_name(event.event)?)), ("where", Value::Object(filters))]),
                )
            }
            ConditionKind::Spent => {
                let step = StepValue::of(first?).and_then(|fact| steps.get(usize::from(fact.step)));
                let step = step.ok_or(DecompileError::Unrepresentable("a spent condition of no step"))?;

                ("spent", Value::from(format!("{{steps.{step}.plan.nullifiers}}")))
            }
        })
    }

    fn text(&self, step: &StepV1) -> Result<&str, DecompileError> {
        utf8(self.view.text(step.name)?)
    }
}
