use crate::{registry::IntentReference, ServiceError};
use sdp_intents_compiler::IdRange;
use serde_json::Value;

/// The interface and the implementation of each intent, read before the compile, so that the
/// service knows which documents to load.
pub(super) fn references(request: &Value) -> Result<Vec<IntentReference>, ServiceError> {
    let intents = request
        .get("intents")
        .and_then(Value::as_array)
        .ok_or_else(|| ServiceError::invalid_request("`intents` is a list of intents"))?;

    let nested = intents
        .iter()
        .enumerate()
        .map(|(position, intent)| crate::nested::references(intent, position))
        .collect::<Result<Vec<_>, _>>()?;

    let own = intents
        .iter()
        .enumerate()
        .map(|(position, intent)| {
            let range = |key: &str| {
                let text = intent.get(key).and_then(Value::as_str).ok_or_else(|| {
                    ServiceError::invalid_request(format!(
                        "intent {position} has no `{key}`, such as `solana.org/token.transfer@^1`"
                    ))
                })?;

                IdRange::parse(text)
                    .map_err(|reason| ServiceError::invalid_request(format!("intent {position}: {reason}")))
            };
            // An intent's implementation is always approved, because `verify_intent` checks it.
            Ok(IntentReference {
                interface: range("interface")?,
                implementation: range("implementation")?,
                allow_unapproved: false,
            })
        })
        .collect::<Result<Vec<_>, ServiceError>>()?;

    Ok(own.into_iter().chain(nested.into_iter().flatten()).collect())
}
