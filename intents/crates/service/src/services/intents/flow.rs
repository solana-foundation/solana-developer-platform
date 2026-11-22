//! A request's steps. A flow implementation lists its steps, which the service reads from the
//! decompiled document. Any other request is one step that holds every intent.

use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::error::ServiceError;
use crate::intents::progress::Progress;
use crate::requests::plan::{IntentRequest, PlanRequest};

/// The name of the one step of a request that is not a flow.
pub const ONLY_STEP: &str = "1";

#[derive(Clone, Debug, Deserialize)]
pub struct FlowStep {
    pub name: String,
    pub intent: StepIntent,
    #[serde(default)]
    pub ready: Option<Map<String, Value>>,
    #[serde(default)]
    pub done: Option<Map<String, Value>>,
    /// What recovers the funds when the flow stops after this step. The service does not run it
    /// yet, and pins it as it pins the step.
    #[serde(default)]
    pub recover: Option<StepIntent>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct StepIntent {
    pub interface: String,
    #[serde(default)]
    pub implementation: Option<String>,
    pub inputs: Map<String, Value>,
}

/// The steps of a request: a flow's, or the request itself as one step.
pub enum Steps {
    Single,
    Flow(Flow),
}

/// A flow implementation: its steps, its outcomes and the event layouts that they read, as the
/// decompiled document names them, and the document itself, which decodes the events.
pub struct Flow {
    pub steps: Vec<FlowStep>,
    pub outcomes: Map<String, Value>,
    pub events: Map<String, Value>,
    pub bytes: Vec<u8>,
}

impl Steps {
    pub fn names(&self) -> Vec<&str> {
        match self {
            Self::Single => vec![ONLY_STEP],
            Self::Flow(flow) => flow.steps.iter().map(|step| step.name.as_str()).collect(),
        }
    }

    /// The step at `position` can share a transaction with the steps before it: it waits for no
    /// condition, and no input names an earlier step, so its bytes do not depend on their results.
    pub fn joins_earlier(&self, position: usize) -> bool {
        let Self::Flow(flow) = self else { return false };

        flow.steps.get(position).is_some_and(|step| {
            step.ready.is_none() && !Value::Object(step.intent.inputs.clone()).to_string().contains("{steps.")
        })
    }

    /// The recovery that the step at `position` names.
    pub fn recovery(&self, position: usize) -> Option<&StepIntent> {
        let Self::Flow(flow) = self else { return None };

        flow.steps.get(position)?.recover.as_ref()
    }

    pub fn condition(&self, position: usize, which: Which) -> Option<&Map<String, Value>> {
        let Self::Flow(flow) = self else {
            return None;
        };
        let step = flow.steps.get(position)?;

        match which {
            Which::Ready => step.ready.as_ref(),
            Which::Done => step.done.as_ref(),
        }
    }
}

#[derive(Clone, Copy)]
pub enum Which {
    Ready,
    Done,
}

/// Values for the references of a flow: the outer intent's inputs, the request's payers, and the
/// facts of the steps that `progress` holds.
pub struct Bindings<'p> {
    pub progress: &'p Progress,
}

impl Bindings<'_> {
    fn intent(&self) -> Option<&IntentRequest> {
        self.progress.request.intents.first()
    }

    /// The value of a string that is exactly one reference, or `None` for any other string.
    pub fn value(&self, text: &str) -> Option<Value> {
        let inner = text.strip_prefix('{')?.strip_suffix('}')?;
        let mut parts = inner.split('.');

        match (parts.next()?, parts.next()?, parts.next(), parts.next()) {
            ("inputs", name, None, None) => self.intent()?.inputs.get(name).cloned(),
            ("payers", name, None, None) => self.payer(name).map(Value::from),
            ("steps", step, Some("plan"), Some("nullifiers")) => {
                Some(json!(self.progress.steps.get(step)?.plan.nullifier_accounts))
            }
            _ => None,
        }
    }

    /// The JSON with each reference replaced by its value.
    pub fn bind(&self, value: &Value) -> Result<Value, ServiceError> {
        match value {
            Value::String(text) if text.starts_with('{') && text.ends_with('}') => self
                .value(text)
                .ok_or_else(|| ServiceError::refused("flow", format!("`{text}` names no value of the flow"))),
            Value::Array(items) => {
                Ok(Value::Array(items.iter().map(|item| self.bind(item)).collect::<Result<_, _>>()?))
            }
            Value::Object(map) => {
                Ok(Value::Object(map.iter().map(|(key, item)| Ok((key.clone(), self.bind(item)?))).collect::<Result<
                    _,
                    ServiceError,
                >>(
                )?))
            }
            other @ (Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_)) => Ok(other.clone()),
        }
    }

    /// A template with each `{inputs.x}` and `{payers.x}` replaced by its value.
    pub fn render(&self, template: &str) -> String {
        let mut rendered = String::with_capacity(template.len());
        let mut rest = template;

        while let Some(start) = rest.find('{') {
            let (text, from_brace) = rest.split_at(start);
            rendered.push_str(text);
            let end = from_brace.find('}').map_or(from_brace.len(), |end| end.saturating_add(1));
            let (reference, after) = from_brace.split_at(end);
            let value = self.value(reference);
            rendered.push_str(&value.as_ref().and_then(Value::as_str).map_or(reference.to_owned(), str::to_owned));
            rest = after;
        }

        rendered.push_str(rest);
        rendered
    }

    fn payer(&self, name: &str) -> Option<&str> {
        let payers = self.progress.request.payers.as_ref()?;
        match name {
            "fee" => payers.fee.as_deref(),
            "rent" => payers.rent.as_deref(),
            _ => None,
        }
    }

    fn pinned_range(&self, range: &str) -> String {
        let id = range.split_once('@').map_or(range, |(id, _)| id);

        self.progress.pinned(id).unwrap_or(range).to_owned()
    }

    pub fn pinned_request(&self) -> PlanRequest {
        let mut request = self.progress.request.clone();
        if let Some(intent) = request.intents.first_mut() {
            intent.interface = self.pinned_range(&intent.interface);
            intent.implementation = intent.implementation.as_deref().map(|range| self.pinned_range(range));
        }

        request
    }

    pub fn steps_request(&self, intents: &[&StepIntent]) -> Result<PlanRequest, ServiceError> {
        let intents = intents.iter().map(|intent| self.step_intent(intent)).collect::<Result<Vec<_>, _>>()?;

        Ok(PlanRequest { intents, ..self.progress.request.clone() })
    }

    fn step_intent(&self, intent: &StepIntent) -> Result<IntentRequest, ServiceError> {
        let inputs = intent
            .inputs
            .iter()
            .map(|(name, value)| Ok((name.clone(), self.bind(value)?)))
            .collect::<Result<Map<String, Value>, ServiceError>>()?;

        Ok(IntentRequest {
            interface: self.pinned_range(&intent.interface),
            implementation: intent.implementation.as_deref().map(|range| self.pinned_range(range)),
            inputs,
            options: self.intent().and_then(|outer| outer.options.clone()),
            ..IntentRequest::default()
        })
    }
}
