//! The registry settings of each document of the tree, from the `index` key of one of its files.
//!
//! A document with one version is one file, which is the head, and its `index` holds the settings.
//! In a folder of versions, one file holds `index`, and `"head": true` in it makes that version
//! the head. The settings read as `crate::settings::read_index` expects, with the head's version.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde_json::{Map, Value};

use crate::tree::{Definition, IndexFile, Kind};

/// A document whose files do not say which one holds the settings, or which one is the head.
pub struct IndexProblem {
    pub path: PathBuf,
    pub text: String,
    pub message: String,
}

pub struct FoundIndexes {
    pub files: Vec<IndexFile>,
    pub problems: Vec<IndexProblem>,
}

/// The settings of each document, in the order of its id.
pub fn index_files(definitions: &[Definition]) -> FoundIndexes {
    let mut documents: BTreeMap<(String, Kind, String), Vec<&Definition>> = BTreeMap::new();

    for definition in definitions {
        let position = &definition.position;
        let key = (position.organization.clone(), position.kind, position.name.clone());
        documents.entry(key).or_default().push(definition);
    }

    let mut found = FoundIndexes { files: Vec::new(), problems: Vec::new() };

    for files in documents.values() {
        match document_index(files) {
            Ok(file) => found.files.push(file),
            Err(problem) => found.problems.push(problem),
        }
    }

    found
}

fn document_index(files: &[&Definition]) -> Result<IndexFile, IndexProblem> {
    let problem = |definition: &Definition, message: String| IndexProblem {
        path: definition.path.clone(),
        text: definition.text.clone(),
        message,
    };

    let [first, ..] = files else {
        return Err(IndexProblem { path: PathBuf::new(), text: String::new(), message: "no file".to_owned() });
    };

    let id = first.position.id();
    let single = files.iter().find(|definition| definition.position.version.is_none());

    let holder = match (single, files.len()) {
        (Some(single), 1) => *single,
        (Some(single), _) => return Err(problem(single, format!("`{id}` is both a file and a folder of versions"))),
        (None, _) => {
            let holders: Vec<&&Definition> = files.iter().filter(|definition| holds_index(definition)).collect();

            match holders.as_slice() {
                [holder] => **holder,
                [] => return Err(problem(first, format!("no version of `{id}` holds `index`"))),
                [_, second, ..] => {
                    return Err(problem(second, format!("only one version of `{id}` holds `index`")));
                }
            }
        }
    };

    let value: Value = serde_json::from_str(&holder.text).unwrap_or(Value::Null);
    let mut index = match value.get("index") {
        None => Map::new(),
        Some(Value::Object(index)) => index.clone(),
        Some(_) => return Err(problem(holder, "`index` is an object".to_owned())),
    };

    let head = match (index.remove("head"), &holder.position.version) {
        (None, None) => value.get("version").and_then(Value::as_str).map(str::to_owned),
        (Some(_), None) => {
            return Err(problem(
                holder,
                "`head` marks one file of a folder of versions. This file is the head.".into(),
            ));
        }
        (None | Some(Value::Bool(false)), Some(_)) => None,
        (Some(Value::Bool(true)), Some(version)) => Some(version.clone()),
        (Some(_), Some(_)) => return Err(problem(holder, "`head` is `true`, or absent".to_owned())),
    };

    if let Some(head) = head {
        index.insert("head".to_owned(), Value::from(head));
    }

    Ok(IndexFile {
        path: holder.path.clone(),
        organization: holder.position.organization.clone(),
        kind: holder.position.kind,
        name: holder.position.name.clone(),
        text: Value::Object(index).to_string(),
    })
}

fn holds_index(definition: &Definition) -> bool {
    serde_json::from_str::<Value>(&definition.text).is_ok_and(|value| value.get("index").is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(file: &IndexFile) -> Value {
        serde_json::from_str(&file.text).unwrap()
    }

    #[test]
    fn a_single_file_is_the_head_and_holds_its_settings() {
        let found = index_files(&[Definition::at(
            "solana.org/interfaces/vault/withdraw.json",
            r#"{ "version": "1.2.0", "index": { "approveNewVersions": true } }"#,
        )]);

        assert!(found.problems.is_empty());
        assert_eq!(settings(&found.files[0]), serde_json::json!({ "approveNewVersions": true, "head": "1.2.0" }));
    }

    #[test]
    fn in_a_folder_the_file_that_holds_index_names_the_head() {
        let files = |head: &str| {
            index_files(&[
                Definition::at("solana.org/interfaces/vault/withdraw/1.0.0.json", r#"{ "version": "1.0.0" }"#),
                Definition::at(
                    "solana.org/interfaces/vault/withdraw/1.1.0.json",
                    &format!(r#"{{ "version": "1.1.0", "index": {{ {head} }} }}"#),
                ),
            ])
        };

        assert_eq!(settings(&files(r#""head": true"#).files[0]), serde_json::json!({ "head": "1.1.0" }));
        assert_eq!(settings(&files("").files[0]), serde_json::json!({}));
        assert_eq!(files(r#""head": "1.1.0""#).problems.len(), 1);
    }

    #[test]
    fn a_folder_needs_exactly_one_file_that_holds_index() {
        let version = |file: &str, index: &str| {
            Definition::at(&format!("solana.org/interfaces/vault/withdraw/{file}"), &format!(r#"{{ {index} }}"#))
        };

        let none = index_files(&[version("1.0.0.json", ""), version("1.1.0.json", "")]);
        let two = index_files(&[version("1.0.0.json", r#""index": {}"#), version("1.1.0.json", r#""index": {}"#)]);
        let both = index_files(&[
            Definition::at("solana.org/interfaces/vault/withdraw.json", "{}"),
            version("1.1.0.json", r#""index": {}"#),
        ]);

        for found in [none, two, both] {
            assert!(found.files.is_empty());
            assert_eq!(found.problems.len(), 1);
        }
    }
}
