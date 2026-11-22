//! Nested intents in a plan request (`DESIGN.md`, 4.7). A stated intent is an input whose value is
//! an intent: `{ "interface", "implementation", "inputs", "options" }`. A witness is the intent that
//! an intent output's accounts hold, in the intent's `witnesses` list, with the account that pays its
//! rent: `{ "interface", "implementation", "inputs", "options", "rentPayer" }`. Their documents load
//! with the request's. A nested intent's amounts are in base units.
//!
//! A nested intent whose implementation is a flow holds every step in one transaction. The service
//! binds each step's intent from the flow's inputs and options, and loads the steps' documents too.

use serde_json::{json, Map, Value};

use sdp_intents_chain::CachedRpc;
use sdp_intents_client::json::from_base58;
use sdp_intents_compiler::{Catalog, IdRange};
use sdp_intents_spec::{Address, RecipeKind};

use crate::error::ServiceError;
use crate::registry::{IndexKey, IntentReference, Registry};

/// A witness compiled against the request's catalog. A witnessed flow holds its step intents.
pub struct CompiledWitness {
    pub interface: Vec<u8>,
    pub implementation: Vec<u8>,
    pub intent: Vec<u8>,
    pub rent_payer: Address,
    pub steps: Vec<Vec<u8>>,
}

impl CompiledWitness {
    pub(crate) fn as_witness(&self) -> sdp_intents_planner::Witness<'_> {
        sdp_intents_planner::Witness {
            interface: &self.interface,
            implementation: &self.implementation,
            intent: &self.intent,
            rent_payer: self.rent_payer,
            steps: &self.steps,
        }
    }
}

/// For each intent of a request, the step intents of its stated flow, and of each witnessed flow.
/// A nested intent that is no flow has none.
#[derive(Default)]
pub struct NestedSteps {
    pub stated: Vec<Vec<Value>>,
    pub witnesses: Vec<Vec<Vec<Value>>>,
}

impl NestedSteps {
    pub async fn read(chain: &CachedRpc, request: &Value) -> Result<Self, ServiceError> {
        let mut steps = Self::default();

        for intent in request.get("intents").and_then(Value::as_array).into_iter().flatten() {
            let inputs = intent.get("inputs").and_then(Value::as_object).into_iter().flat_map(|inputs| inputs.values());
            let stated = inputs
                .into_iter()
                .find(|value| value.get("interface").is_some() && value.get("implementation").is_some());
            let stated_steps = match stated {
                Some(stated) => step_intents(chain, stated).await?,
                None => Vec::new(),
            };
            let mut witness_steps = Vec::new();

            for witness in intent.get("witnesses").and_then(Value::as_array).into_iter().flatten() {
                witness_steps.push(step_intents(chain, witness).await?);
            }

            steps.stated.push(stated_steps);
            steps.witnesses.push(witness_steps);
        }

        Ok(steps)
    }

    /// The documents that the steps name.
    pub fn references(&self) -> Result<Vec<IntentReference>, ServiceError> {
        let witnessed = self.witnesses.iter().flatten();

        self.stated.iter().chain(witnessed).flatten().map(|step| reference(step, 0)).collect()
    }
}

/// The step intents of a nested intent whose implementation is a flow, in order, or none for any
/// other nested intent. A step binds the flow's inputs, its literals, and the flow's options. A step
/// cannot name a payer or another step, because one transaction runs every step for the signer.
pub async fn step_intents(chain: &CachedRpc, nested: &Value) -> Result<Vec<Value>, ServiceError> {
    let reference = reference(nested, 0)?;
    let documents = Registry { chain }.intent_documents(core::slice::from_ref(&reference)).await?;
    let Some(documents) = documents.first() else { return Ok(Vec::new()) };
    let implementation =
        sdp_intents_spec::Implementation::parse(&documents.implementation.bytes).map_err(ServiceError::bad_document)?;

    if implementation.recipe().map_err(ServiceError::bad_document)? != RecipeKind::Flow {
        return Ok(Vec::new());
    }

    let version = implementation.id().version;
    let published =
        crate::resources::version(chain, IndexKey::implementation(&reference.implementation.id), version).await?;
    let steps = published.pointer("/document/recipe/steps").and_then(Value::as_array).cloned().unwrap_or_default();
    let inputs = nested.get("inputs").and_then(Value::as_object).cloned().unwrap_or_default();
    let options = nested.get("options").cloned().unwrap_or_else(|| json!({}));

    steps
        .iter()
        .map(|step| {
            let intent =
                step.get("intent").ok_or_else(|| ServiceError::refused("flow", "a flow step names no intent"))?;

            Ok(json!({
                "interface": intent.get("interface"),
                "implementation": intent.get("implementation"),
                "inputs": bind(intent.get("inputs").unwrap_or(&Value::Null), &inputs)?,
                "options": options,
            }))
        })
        .collect()
}

/// `value` with each `{inputs.<name>}` replaced by the flow's input.
fn bind(value: &Value, inputs: &Map<String, Value>) -> Result<Value, ServiceError> {
    match value {
        Value::String(text) if text.starts_with('{') && text.ends_with('}') => {
            let name = text.strip_prefix("{inputs.").and_then(|rest| rest.strip_suffix('}')).ok_or_else(|| {
                ServiceError::refused(
                    "flow",
                    format!("a nested flow's step names `{text}`, which one transaction cannot bind"),
                )
            })?;

            Ok(inputs.get(name).cloned().unwrap_or(Value::Null))
        }
        Value::Array(items) => items.iter().map(|item| bind(item, inputs)).collect::<Result<_, _>>().map(Value::Array),
        Value::Object(map) => map
            .iter()
            .map(|(key, item)| Ok((key.clone(), bind(item, inputs)?)))
            .collect::<Result<Map<_, _>, ServiceError>>()
            .map(Value::Object),
        other @ (Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_)) => Ok(other.clone()),
    }
}

/// Compiles each step intent, which the request's catalog holds the documents of.
pub fn compile_steps(catalog: &Catalog, steps: &[Value]) -> Result<Vec<Vec<u8>>, ServiceError> {
    steps
        .iter()
        .map(|step| {
            let text = json!({
                "spec": "sdp-intents@1.0",
                "kind": "intent",
                "interface": step.get("interface"),
                "implementation": step.get("implementation"),
                "inputs": step.get("inputs"),
                "options": step.get("options"),
            })
            .to_string();

            catalog
                .compile_intent(&text)
                .map(|compiled| compiled.bytes)
                .map_err(|report| ServiceError::compile(&report, &text))
        })
        .collect()
}

/// The documents that an intent's stated intents and witnesses name.
pub fn references(intent: &Value, position: usize) -> Result<Vec<IntentReference>, ServiceError> {
    let inputs = intent.get("inputs").and_then(Value::as_object).into_iter().flat_map(|inputs| inputs.values());
    let stated = inputs.filter(|value| value.get("interface").is_some() && value.get("implementation").is_some());
    let witnesses = intent.get("witnesses").and_then(Value::as_array).into_iter().flatten();

    stated.chain(witnesses).map(|nested| reference(nested, position)).collect()
}

fn reference(nested: &Value, position: usize) -> Result<IntentReference, ServiceError> {
    let range = |key: &str| {
        let text = nested.get(key).and_then(Value::as_str).ok_or_else(|| {
            ServiceError::invalid_request(format!("a nested intent of intent {position} has no `{key}`"))
        })?;

        IdRange::parse(text).map_err(|reason| ServiceError::invalid_request(format!("intent {position}: {reason}")))
    };

    Ok(IntentReference {
        interface: range("interface")?,
        implementation: range("implementation")?,
        allow_unapproved: false,
    })
}

/// Takes each intent's `witnesses` out of the request, which the plan's compiler does not read, in
/// the order of the intents.
pub fn take_witnesses(request: &mut Value) -> Vec<Vec<Value>> {
    let intents = request.get_mut("intents").and_then(Value::as_array_mut).into_iter().flatten();

    intents
        .map(|intent| match intent.as_object_mut().and_then(|intent| intent.remove("witnesses")) {
            Some(Value::Array(witnesses)) => witnesses,
            _ => Vec::new(),
        })
        .collect()
}

/// Compiles each witness as an intent of its own. `steps` holds each witness's step intents, or none.
pub fn compile_witnesses(
    catalog: &Catalog,
    witnesses: &[Value],
    steps: &[Vec<Value>],
) -> Result<Vec<CompiledWitness>, ServiceError> {
    witnesses
        .iter()
        .zip(steps.iter().map(Vec::as_slice).chain(core::iter::repeat(&[][..])))
        .map(|(witness, steps)| {
            let rent_payer =
                witness.get("rentPayer").and_then(Value::as_str).and_then(from_base58).ok_or_else(|| {
                    ServiceError::invalid_request("a witness needs `rentPayer`, the account that pays its rent")
                })?;
            let text = json!({
                "spec": "sdp-intents@1.0",
                "kind": "intent",
                "interface": witness.get("interface"),
                "implementation": witness.get("implementation"),
                "inputs": witness.get("inputs"),
                "options": witness.get("options").cloned().unwrap_or_else(|| json!({})),
            })
            .to_string();
            let compiled = catalog.compile_intent(&text).map_err(|report| ServiceError::compile(&report, &text))?;

            Ok(CompiledWitness {
                interface: compiled.interface.bytes.clone(),
                implementation: compiled.implementation.bytes.clone(),
                intent: compiled.bytes,
                rent_payer,
                steps: compile_steps(catalog, steps)?,
            })
        })
        .collect()
}
