//! What a landed transaction reports for each intent of its plan (`DESIGN.md`, 4.1), for
//! `@sdp/intents-verifier`'s `landed`. The input is JSON: `{ transaction, intents }`, where
//! `transaction` is RPC's `getTransaction` answer with the transaction in base64, and each intent
//! holds base64 `interface`, `implementation`, `intent`, and `outputs`, and its `span`. The caller
//! reads each document from the registry by the intent's ids, so this module trusts only what the
//! caller fetched. Amounts stay in base units, because the module reads no mint.

use serde_json::{json, Value};

use sdp_intents_message::LandedKeys;
use sdp_intents_planner::{landed_json, landed_outputs, LandedIntent, LandedTransaction};
use sdp_intents_spec::Interface;

/// `{ "intents": [{ outputs, absent }] }`, or `{ "error": { code, message } }`.
pub fn landed_json_answer(input: &[u8]) -> Value {
    match read(input) {
        Ok(intents) => json!({ "intents": intents }),
        Err(message) => json!({ "error": { "code": "badLanded", "message": message } }),
    }
}

/// An intent of the input, with its documents decoded.
struct Documents {
    interface: Vec<u8>,
    implementation: Vec<u8>,
    intent: Vec<u8>,
    outputs: Vec<u8>,
    span: core::ops::Range<usize>,
}

fn read(input: &[u8]) -> Result<Vec<Value>, String> {
    let body: Value = serde_json::from_slice(input).map_err(|error| format!("the input is not JSON: {error}"))?;
    let answer = body.get("transaction").ok_or("the input holds no `transaction`")?;
    let encoded = answer.pointer("/transaction/0").and_then(Value::as_str).ok_or("the transaction is not base64")?;
    let keys = LandedKeys::read(&base64(encoded)?).map_err(|error| error.to_string())?;
    let transaction = LandedTransaction::read(answer, keys.landed_message())?;
    let entries = body.get("intents").and_then(Value::as_array).ok_or("the input holds no `intents`")?;
    let intents = entries.iter().map(documents).collect::<Result<Vec<_>, String>>()?;
    let shared = intents.len() > 1;

    intents
        .iter()
        .map(|documents| {
            let intent = LandedIntent {
                interface: &documents.interface,
                implementation: &documents.implementation,
                intent: &documents.intent,
                outputs: &documents.outputs,
                span: documents.span.clone(),
                shared,
            };
            let outputs = landed_outputs(&intent, &transaction).map_err(|error| error.to_string())?;
            let interface = Interface::parse(&documents.interface).map_err(|error| error.to_string())?;

            Ok(landed_json(&outputs, &interface, &[]))
        })
        .collect()
}

fn documents(entry: &Value) -> Result<Documents, String> {
    let field = |key: &str| -> Result<Vec<u8>, String> {
        base64(entry.get(key).and_then(Value::as_str).ok_or_else(|| format!("an intent holds no `{key}`"))?)
    };
    let position = |key: &str| -> Result<usize, String> {
        let number =
            entry.pointer(&format!("/span/{key}")).and_then(Value::as_u64).ok_or("an intent holds no `span`")?;

        usize::try_from(number).map_err(|_| "a span is too large".to_owned())
    };

    Ok(Documents {
        interface: field("interface")?,
        implementation: field("implementation")?,
        intent: field("intent")?,
        outputs: field("outputs")?,
        span: position("start")?..position("end")?,
    })
}

fn base64(text: &str) -> Result<Vec<u8>, String> {
    use base64::Engine as _;

    base64::engine::general_purpose::STANDARD.decode(text).map_err(|error| format!("not base64: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_an_input_without_a_transaction() {
        assert_eq!(landed_json_answer(b"{}")["error"]["code"], "badLanded");
        assert_eq!(landed_json_answer(b"not json")["error"]["code"], "badLanded");
    }
}
