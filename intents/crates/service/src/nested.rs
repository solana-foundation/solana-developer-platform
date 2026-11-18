//! Nested intents in a plan request (`DESIGN.md`, 4.7). A stated intent is an input whose value is
//! an intent: `{ "interface", "implementation", "inputs", "options" }`. A witness is the intent that
//! an intent output's accounts hold, in the intent's `witnesses` list, with the account that pays its
//! rent: `{ "interface", "implementation", "inputs", "options", "rentPayer" }`. Their documents load
//! with the request's. A nested intent's amounts are in base units.

use serde_json::{json, Value};

use sdp_intents_compiler::{Catalog, IdRange};
use sdp_intents_spec::Address;

use crate::error::ServiceError;
use crate::registry::IntentReference;

/// A witness compiled against the request's catalog.
pub struct CompiledWitness {
    pub interface: Vec<u8>,
    pub implementation: Vec<u8>,
    pub intent: Vec<u8>,
    pub rent_payer: Address,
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

/// Compiles each witness as an intent of its own.
pub fn compile_witnesses(catalog: &Catalog, witnesses: &[Value]) -> Result<Vec<CompiledWitness>, ServiceError> {
    witnesses
        .iter()
        .map(|witness| {
            let rent_payer = witness
                .get("rentPayer")
                .and_then(Value::as_str)
                .and_then(|text| bs58::decode(text).into_vec().ok())
                .and_then(|bytes| <[u8; 32]>::try_from(bytes).ok())
                .ok_or_else(|| {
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
                rent_payer: Address(rent_payer),
            })
        })
        .collect()
}
