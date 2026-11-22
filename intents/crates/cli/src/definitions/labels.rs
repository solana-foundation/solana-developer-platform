//! An organization's labels lists, `<organization>/labels/<name folders>.json` (`DESIGN.md`, 4.5):
//! `{ "id": "solana.org/tokens", "labels": [{ "address", "label", "kind" }] }`. A list suggests
//! values to UIs. No message prints it, because its owner can change it.

use serde_json::Value;

use sdp_intents_client::json::from_base58;
use sdp_intents_compiler::diagnostic::{Code, Diagnostic, Report};
use sdp_intents_registry_client::LabelEntry;
use sdp_intents_spec::labels::{check_kind, check_label};

use crate::tree::LabelsFile;

/// A list as its file states it, in the file's order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LabelsList {
    pub organization: String,
    pub name: String,
    pub entries: Vec<LabelEntry>,
}

/// The list in `file`, or its findings: an id that is not the file's place, an entry that the
/// registry would refuse, and an address or a label that two entries share.
pub fn read_list(file: &LabelsFile) -> Result<LabelsList, Report> {
    let value: Value = serde_json::from_str(&file.text).map_err(|error| Report {
        diagnostics: vec![Diagnostic::new(Code::InvalidJson, "", error.to_string())],
        syntax: None,
    })?;

    let mut findings = Vec::new();
    let id = format!("{}/{}", file.organization, file.name);

    if value.get("id").and_then(Value::as_str) != Some(id.as_str()) {
        findings.push(Diagnostic::new(Code::PathMismatch, "/id", format!("the id of this file's list is `{id}`")));
    }

    if let Some(fields) = value.as_object() {
        let unknown = fields.keys().filter(|key| !matches!(key.as_str(), "id" | "labels"));
        findings.extend(
            unknown.map(|key| Diagnostic::new(Code::UnknownKey, &format!("/{key}"), format!("unknown key `{key}`"))),
        );
    }

    let items = value.get("labels").and_then(Value::as_array).cloned().unwrap_or_default();
    let entries: Vec<LabelEntry> =
        items.iter().enumerate().filter_map(|(index, item)| entry(item, index, &mut findings)).collect();

    entries.iter().enumerate().for_each(|(index, entry)| {
        let earlier = entries.get(..index).unwrap_or_default();
        let pointer = format!("/labels/{index}");

        if earlier.iter().any(|other| other.address == entry.address) {
            findings.push(Diagnostic::new(Code::DuplicateName, &pointer, "an earlier entry labels this address"));
        }

        if earlier.iter().any(|other| other.label == entry.label) {
            findings.push(Diagnostic::new(Code::DuplicateName, &pointer, "an earlier entry has this label"));
        }
    });

    match findings.is_empty() {
        true => Ok(LabelsList { organization: file.organization.clone(), name: file.name.clone(), entries }),
        false => Err(Report { diagnostics: findings, syntax: None }),
    }
}

fn entry(item: &Value, index: usize, findings: &mut Vec<Diagnostic>) -> Option<LabelEntry> {
    let pointer = format!("/labels/{index}");
    let text = |key: &str| item.get(key).and_then(Value::as_str);
    let address = text("address").and_then(from_base58);
    let label = text("label").map(|label| check_label(label).map(|()| label));
    let kind = text("kind").map(|kind| check_kind(kind).map(|()| kind));

    match (address, label, kind) {
        (Some(address), Some(Ok(label)), Some(Ok(kind))) => {
            Some(LabelEntry { address, label: label.to_owned(), kind: kind.to_owned() })
        }
        (address, label, kind) => {
            let message = match (address, label, kind) {
                (None, _, _) => "`address` is a base58 address".to_owned(),
                (_, Some(Err(error)), _) | (_, _, Some(Err(error))) => error.to_string(),
                _ => "an entry is `{ \"address\", \"label\", \"kind\" }`".to_owned(),
            };
            findings.push(Diagnostic::new(Code::InvalidValue, &pointer, message));

            None
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    const USDC: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

    fn file(text: &str) -> LabelsFile {
        LabelsFile {
            path: PathBuf::from("solana.org/labels/tokens.json"),
            organization: "solana.org".into(),
            name: "tokens".into(),
            text: text.into(),
        }
    }

    #[test]
    fn reads_a_list_and_refuses_a_shared_address_or_label() {
        let list = read_list(&file(&format!(
            r#"{{ "id": "solana.org/tokens", "labels": [{{ "address": "{USDC}", "label": "USDC", "kind": "mint" }}] }}"#
        )))
        .unwrap();
        assert_eq!(list.entries.len(), 1);

        let twice = format!(
            r#"{{ "id": "solana.org/tokens", "labels": [
                {{ "address": "{USDC}", "label": "USDC", "kind": "mint" }},
                {{ "address": "{USDC}", "label": "USD Coin", "kind": "mint" }} ] }}"#
        );

        assert_eq!(read_list(&file(&twice)).unwrap_err().codes(), [Code::DuplicateName]);

        let wrong = r#"{ "id": "solana.org/other", "labels": [{ "address": "x", "label": "A|B", "kind": "Mint" }] }"#;
        assert_eq!(read_list(&file(wrong)).unwrap_err().codes(), [Code::PathMismatch, Code::InvalidValue]);
    }
}
