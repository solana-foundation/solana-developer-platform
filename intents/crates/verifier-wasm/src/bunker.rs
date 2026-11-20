//! A bunker's addresses (`programs/bunker`) and the bytes that its owner signs, for
//! `@sdp/intents-verifier`'s `bunker` and `ownerMessages`. A page derives each itself, so it never
//! labels an address that a service names as the owner's own, and its wallet signs no bytes that a
//! service chose. The input is JSON: `{ "owner": base58 }`, and `text` for `ownerMessages`.

use serde_json::{json, Value};

use base64::Engine as _;
use sdp_intents_bunker_text::{BUNKER_PROGRAM, BUNKER_SEED, BUNKER_VAULT_SEED};

use sdp_intents_bunker_proof::PaddedText;
use sdp_intents_planner::json::{base58, from_base58};
use sdp_intents_spec::Address;

/// `{ "bunker": base58, "vault": base58 }`, or `{ "error": { code, message } }`.
pub fn bunker_json_answer(input: &[u8]) -> Value {
    let Some(owner) = owner_of(input) else { return error("the input is `{ \"owner\": base58 }`") };
    let find = |seed: &[u8]| sdp_intents_engine::find_program_address(&[seed, &owner.0], &BUNKER_PROGRAM);

    match (find(BUNKER_SEED), find(BUNKER_VAULT_SEED)) {
        (Some(bunker), Some(vault)) => json!({ "bunker": base58(&bunker), "vault": base58(&vault) }),
        _ => error("the owner's bunker has no program address"),
    }
}

/// `{ "derivation": base64, "spend"?: base64 }`: the derivation message that the owner signs once,
/// and the spend's text padded to its circuit, when the input holds `text`.
pub fn owner_messages_json_answer(input: &[u8]) -> Value {
    let Some(owner) = owner_of(input) else { return error("the input is `{ \"owner\": base58, \"text\"? }`") };
    let base64 = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
    let derivation = base64(&sdp_intents_bunker_text::derivation_message(&owner));
    let text = serde_json::from_slice::<Value>(input).ok().and_then(|input| input.get("text").cloned());

    match text {
        None => json!({ "derivation": derivation }),
        Some(Value::String(text)) => match PaddedText::of(text.as_bytes()) {
            Ok(padded) => json!({ "derivation": derivation, "spend": base64(padded.as_bytes()) }),
            Err(_) => error("the text is longer than a bunker signs"),
        },
        Some(_) => error("`text` is a string"),
    }
}

fn owner_of(input: &[u8]) -> Option<Address> {
    serde_json::from_slice::<Value>(input).ok()?.get("owner")?.as_str().and_then(from_base58)
}

fn error(message: &str) -> Value {
    json!({ "error": { "code": "badOwner", "message": message } })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The page's vault is the one that the bunker program and the client derive.
    #[test]
    fn derives_the_addresses_that_the_client_derives() {
        let owner = sdp_intents_spec::Address([5; 32]);
        let expected = sdp_intents_check_call::bunker::addresses(&owner).unwrap();
        let answer = bunker_json_answer(json!({ "owner": base58(&owner) }).to_string().as_bytes());

        assert_eq!(answer["bunker"], base58(&expected.bunker));
        assert_eq!(answer["vault"], base58(&expected.vault));
        assert_eq!(bunker_json_answer(b"{}")["error"]["code"], "badOwner");
    }

    /// A spend's text is padded with spaces to its circuit's size, as the program commits to it.
    #[test]
    fn pads_the_text_to_its_circuit() {
        let owner = base58(&Address([5; 32]));
        let answer = owner_messages_json_answer(json!({ "owner": owner, "text": "hi" }).to_string().as_bytes());
        let spend = base64::engine::general_purpose::STANDARD.decode(answer["spend"].as_str().unwrap()).unwrap();

        assert_eq!(spend.len(), sdp_intents_bunker_proof::SMALL_TEXT);
        assert!(spend.starts_with(b"hi ") && spend.iter().skip(2).all(|byte| *byte == b' '));
        assert!(answer["derivation"].is_string());
    }
}
