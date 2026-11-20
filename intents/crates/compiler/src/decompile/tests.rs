//! Decompiles every definition in `intents/definitions`, and compiles the JSON again.

use std::fs;
use std::path::{Path, PathBuf};

use sdp_intents_spec::wire::DocumentIdV1;
use sdp_intents_spec::{Address, SpecError};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{decompile_circuit, decompile_implementation, decompile_interface, DecompileError, Organizations};
use crate::Catalog;

const DEFINITIONS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../definitions");

struct Definition {
    path: String,
    text: String,
    bytes: Vec<u8>,
    /// The interface of an implementation.
    implements: Option<DocumentIdV1>,
}

struct Tree {
    circuits: Vec<Definition>,
    interfaces: Vec<Definition>,
    implementations: Vec<Definition>,
}

fn publisher(organization: &str) -> Address {
    Address(Sha256::digest(organization.as_bytes()).into())
}

fn organization_names() -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(DEFINITIONS)
        .unwrap()
        .map(|entry| entry.unwrap())
        .filter(|entry| entry.path().is_dir())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();

    names.sort();
    names
}

fn organizations() -> Organizations {
    organization_names().into_iter().map(|name| (publisher(&name), name)).collect()
}

fn publishers() -> Catalog {
    organization_names().iter().fold(Catalog::default(), |catalog, name| catalog.with_publisher(name, publisher(name)))
}

struct SourceFile {
    path: String,
    text: String,
}

/// `{organization}/{folder}/{name folders}/{version}.json`, without the index files.
fn files(folder: &str) -> Vec<SourceFile> {
    let mut folders: Vec<PathBuf> = organization_names()
        .iter()
        .map(|organization| Path::new(DEFINITIONS).join(organization).join(folder))
        .collect();
    let mut paths = Vec::new();

    while let Some(folder) = folders.pop() {
        for path in fs::read_dir(folder).into_iter().flatten().map(|entry| entry.unwrap().path()) {
            match path.is_dir() {
                true => folders.push(path),
                false => paths.push(path),
            }
        }
    }

    let mut files: Vec<SourceFile> = paths
        .into_iter()
        .filter(|path| path.extension().is_some_and(|extension| extension == "json"))
        .filter(|path| path.file_name().is_some_and(|name| name != "index.json"))
        .map(|path| {
            let relative = path.strip_prefix(DEFINITIONS).unwrap().to_string_lossy().into_owned();

            SourceFile { path: relative, text: fs::read_to_string(&path).unwrap() }
        })
        .collect();

    files.sort_by(|left, right| left.path.cmp(&right.path));
    files
}

fn compile_tree() -> Tree {
    let mut catalog = publishers();
    let circuits = files("circuits")
        .into_iter()
        .map(|SourceFile { path, text }| {
            let bytes = catalog.compile_circuit(&text).unwrap().bytes.clone();

            Definition { path, text, bytes, implements: None }
        })
        .collect();
    let interfaces = files("interfaces")
        .into_iter()
        .map(|SourceFile { path, text }| {
            let bytes = catalog.compile_interface(&text).unwrap().bytes.clone();

            Definition { path, text, bytes, implements: None }
        })
        .collect();

    // A flow names other implementations, so it compiles after them.
    let (flows, others): (Vec<SourceFile>, Vec<SourceFile>) =
        files("implementations").into_iter().partition(|file| file.text.contains(r#""kind": "flow""#));
    let implementations = others
        .into_iter()
        .chain(flows)
        .map(|SourceFile { path, text }| {
            let compiled = catalog.compile_implementation(&text).unwrap();

            Definition { bytes: compiled.bytes.clone(), implements: Some(compiled.implements), path, text }
        })
        .collect();

    Tree { circuits, interfaces, implementations }
}

struct Decompiled<'t> {
    definition: &'t Definition,
    json: Value,
}

impl Tree {
    fn interface_of(&self, implementation: &Definition) -> &[u8] {
        let implements = implementation.implements.unwrap();

        self.interfaces
            .iter()
            .map(|interface| interface.bytes.as_slice())
            .find(|bytes| {
                let id = sdp_intents_spec::Interface::parse(bytes).unwrap().id();

                id.publisher == implements.publisher && id.name_hash == implements.name_hash
            })
            .unwrap()
    }

    fn decompiled(&self) -> Vec<Decompiled<'_>> {
        let organizations = organizations();
        let circuits = self.circuits.iter().map(|definition| Decompiled {
            definition,
            json: decompile_circuit(&definition.bytes, &organizations).unwrap(),
        });
        let interfaces = self.interfaces.iter().map(|definition| Decompiled {
            definition,
            json: decompile_interface(&definition.bytes, &organizations).unwrap(),
        });

        let implementations = self.implementations.iter().map(|definition| {
            let interface = self.interface_of(definition);

            Decompiled {
                definition,
                json: decompile_implementation(&definition.bytes, interface, &organizations).unwrap(),
            }
        });

        circuits.chain(interfaces).chain(implementations).collect()
    }
}

#[test]
fn every_definition_compiles_back_to_its_bytes() {
    let tree = compile_tree();
    let mut catalog = publishers();

    assert!(!tree.circuits.is_empty() && !tree.interfaces.is_empty() && !tree.implementations.is_empty());

    for Decompiled { definition, json } in tree.decompiled() {
        let text = serde_json::to_string_pretty(&json).unwrap();
        let compiled = match (json.get("kind").and_then(Value::as_str), definition.implements) {
            (Some("circuit"), _) => catalog.compile_circuit(&text).map(|compiled| compiled.bytes.clone()),
            (_, None) => catalog.compile_interface(&text).map(|compiled| compiled.bytes.clone()),
            (_, Some(_)) => catalog.compile_implementation(&text).map(|compiled| compiled.bytes.clone()),
        };

        let bytes = compiled.unwrap_or_else(|report| panic!("{}", report.render(&definition.path, &text)));

        assert!(bytes == definition.bytes, "{} compiles to other bytes:\n{text}", definition.path);
    }
}

/// The keys that the compiler drops, removed from a source file.
fn without_dropped_keys(value: &Value, top: bool) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .filter(|(key, _)| key.as_str() != "annotations" && !(top && matches!(key.as_str(), "name" | "index")))
                .map(|(key, value)| (key.clone(), without_dropped_keys(value, false)))
                .collect(),
        ),
        Value::Array(values) => Value::Array(values.iter().map(|value| without_dropped_keys(value, false)).collect()),
        other @ Value::Null | other @ Value::Bool(_) | other @ Value::Number(_) | other @ Value::String(_) => {
            other.clone()
        }
    }
}

/// Every place where `decompiled` differs from `source`, including the order of keys.
fn differences(pointer: &str, source: &Value, decompiled: &Value) -> Vec<String> {
    match (source, decompiled) {
        (Value::Object(source), Value::Object(decompiled)) => {
            let source_keys: Vec<&String> = source.keys().collect();
            let decompiled_keys: Vec<&String> = decompiled.keys().collect();
            let order = (source_keys != decompiled_keys)
                .then(|| format!("{pointer}: keys {source_keys:?} became {decompiled_keys:?}"));

            let nested = source.iter().filter_map(|(key, value)| Some((key, value, decompiled.get(key)?)));

            order
                .into_iter()
                .chain(
                    nested.flat_map(|(key, source, decompiled)| {
                        differences(&format!("{pointer}/{key}"), source, decompiled)
                    }),
                )
                .collect()
        }
        (Value::Array(source), Value::Array(decompiled)) if source.len() == decompiled.len() => source
            .iter()
            .zip(decompiled)
            .enumerate()
            .flat_map(|(index, (source, decompiled))| differences(&format!("{pointer}/{index}"), source, decompiled))
            .collect(),
        _ if source == decompiled => Vec::new(),
        _ => vec![format!("{pointer}: {source} became {decompiled}")],
    }
}

/// The definitions write the cluster as its genesis hash, and the decompiler writes its name. One
/// account of the definitions writes `signer` before `writable`.
#[test]
fn decompiled_json_differs_from_the_source_only_in_canonical_spellings() {
    let tree = compile_tree();
    let mut found: Vec<String> = tree
        .decompiled()
        .into_iter()
        .flat_map(|Decompiled { definition, json }| {
            let source = without_dropped_keys(&serde_json::from_str(&definition.text).unwrap(), true);

            differences("", &source, &json).into_iter().map(|difference| format!("{} {difference}", definition.path))
        })
        .collect();

    found.sort();

    let clusters = tree.implementations.iter().map(|definition| {
        format!("{} /cluster: \"5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d\" became \"mainnet\"", definition.path)
    });

    let flag_order = "solana.org/implementations/hastra/prime/vault/withdraw.json /recipe/accounts/1: \
                      keys [\"name\", \"address\", \"signer\", \"writable\"] became [\"name\", \"address\", \"writable\", \"signer\"]";

    let mut expected: Vec<String> = clusters.chain([flag_order.to_owned()]).collect();
    expected.sort();

    assert_eq!(found, expected, "\n{}", found.join("\n"));
}

#[test]
fn an_unknown_publisher_or_another_interface_is_an_error() {
    let tree = compile_tree();
    let implementation = tree.implementations.first().unwrap();
    let interface = tree.interface_of(implementation);
    let other = tree.interfaces.iter().find(|definition| definition.bytes != interface).unwrap();

    assert!(matches!(decompile_interface(interface, &Organizations::new()), Err(DecompileError::UnknownPublisher(_))));
    assert_eq!(
        decompile_implementation(&implementation.bytes, &other.bytes, &organizations()),
        Err(DecompileError::WrongInterface)
    );
}

#[test]
fn bytes_that_do_not_parse_are_an_error() {
    let tree = compile_tree();
    let interface = &tree.interfaces.first().unwrap().bytes;
    let cut = interface.get(..interface.len().saturating_sub(1)).unwrap();

    assert_eq!(decompile_interface(cut, &organizations()), Err(DecompileError::Spec(SpecError::LengthMismatch)));
    assert_eq!(
        decompile_implementation(interface, interface, &organizations()),
        Err(DecompileError::Spec(SpecError::WrongKind))
    );
}

/// A declared account that looks like one the compiler adds stays declared, because its name comes
/// before the instruction literals in the pool.
const DECLARED_PROGRAM: &str = r#"{
  "spec": "sdp-intents@1.0", "kind": "implementation", "id": "solana.org/declared-program", "version": "1.0.0",
  "cluster": "mainnet", "implements": "solana.org/token.transfer@^1",
  "message": "transfer {inputs.amount} SOL to {inputs.to}",
  "recipe": {
    "kind": "static",
    "accounts": [
      { "name": "from", "address": "{inputs.from}", "writable": true, "signer": true },
      { "name": "systemProgram", "address": "11111111111111111111111111111111" },
      { "name": "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", "address": "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" }
    ],
    "instructions": [
      { "program": "11111111111111111111111111111111", "accounts": ["from"], "data": [{ "value": "02000000", "encoding": "hex" }] },
      { "program": "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", "accounts": [], "data": [{ "value": "6869", "encoding": "hex" }] }
    ]
  }
}"#;

#[test]
fn keeps_a_declared_account_that_looks_added() {
    let mut catalog = crate::test_support::catalog();
    let interface = catalog.interfaces().next().unwrap().bytes.clone();
    let bytes = catalog.compile_implementation(DECLARED_PROGRAM).unwrap().bytes.clone();
    let organizations = Organizations::from([(crate::test_support::SOLANA_ORG, "solana.org".to_owned())]);

    let json = decompile_implementation(&bytes, &interface, &organizations).unwrap();
    let recompiled = catalog.compile_implementation(&json.to_string()).unwrap();

    assert_eq!(json.pointer("/recipe/accounts").and_then(Value::as_array).map(Vec::len), Some(3));
    assert_eq!(recompiled.bytes, bytes);
}

/// A flow's tier is the worst tier of its steps, and a flow outside the tiers does not parse.
#[test]
fn a_flow_takes_the_worst_tier_of_its_steps() {
    let tree = compile_tree();
    let flow = tree.implementations.iter().find(|definition| definition.path.contains("shieldFirst")).unwrap();
    let implementation = sdp_intents_spec::Implementation::parse(&flow.bytes).unwrap();
    assert_eq!(implementation.declared_flow_tier().unwrap().map(|tier| tier.claimed()), Some(2));

    let flow_doc = implementation.flow().unwrap().unwrap();
    let flow_doc_start = core::ptr::from_ref(flow_doc).addr() - flow.bytes.as_ptr().addr();
    let mut untiered = flow.bytes.clone();
    untiered[flow_doc_start + core::mem::offset_of!(sdp_intents_spec::wire::FlowDocV1, max_tier)] = 0;

    assert!(sdp_intents_spec::Implementation::parse(&untiered).is_err());
}

/// Every circuit, interface, and implementation but the flows, with `edit` applied to each
/// implementation's text, and the text of the `privacyRings.token.transfer.shieldFirst` flow.
fn catalog_and_flow(edit: impl Fn(&str) -> String) -> (Catalog, String) {
    let mut catalog = publishers();
    for file in files("circuits") {
        catalog.compile_circuit(&file.text).unwrap();
    }

    for file in files("interfaces") {
        catalog.compile_interface(&file.text).unwrap();
    }

    let (flows, others): (Vec<SourceFile>, Vec<SourceFile>) =
        files("implementations").into_iter().partition(|file| file.text.contains(r#""kind": "flow""#));

    for file in &others {
        catalog.compile_implementation(&edit(&file.text)).unwrap();
    }

    let flow = flows.into_iter().find(|file| file.path.contains("shieldFirst")).unwrap();

    (catalog, flow.text)
}

fn codes(report: &crate::diagnostic::Report) -> Vec<crate::diagnostic::Code> {
    report.diagnostics.iter().map(|finding| finding.code).collect()
}

/// The shield sends at most the amount publicly, and the private transfer none of it, so together
/// they keep the transfer's guarantee that the sender sends at most the amount.
#[test]
fn a_flow_compiles_only_when_its_steps_prove_its_guarantees() {
    let (mut catalog, flow) = catalog_and_flow(str::to_owned);
    assert!(catalog.compile_implementation(&flow).is_ok());

    let unbounded = |text: &str| {
        text.replace(
            r#""noOutflow": { "from": "{inputs.from}", "mint": "{inputs.mint}" },"#,
            r#""noOtherOutflows": { "from": "{inputs.from}" },"#,
        )
    };
    let (mut catalog, flow) = catalog_and_flow(unbounded);
    let report = catalog.compile_implementation(&flow).unwrap_err();

    assert!(report.diagnostics.iter().any(|finding| finding.message.contains("the steps do not guarantee")));
}

/// A flow that stops after its first step has received nothing, so it cannot promise an inflow.
#[test]
fn a_flow_cannot_guarantee_an_inflow() {
    let (mut catalog, flow) = catalog_and_flow(str::to_owned);
    let inflow = flow.replacen(
        r#""recipe": {"#,
        r#""postConditions": [{ "inflow": { "to": "{inputs.to}", "mint": "{inputs.mint}", "min": "{inputs.amount}" }, "message": "the recipient receives the amount" }],
  "recipe": {"#,
        1,
    );
    let report = catalog.compile_implementation(&inflow).unwrap_err();

    assert!(
        report.diagnostics.iter().any(|finding| finding.message.contains("cannot guarantee an inflow")),
        "{:?}",
        codes(&report)
    );
}

/// `progress` names a step by its name, so a flow refuses two steps of one name.
#[test]
fn a_flow_refuses_two_steps_of_one_name() {
    let (mut catalog, flow) = catalog_and_flow(str::to_owned);
    let renamed = flow.replace(r#""name": "transfer""#, r#""name": "shield""#);
    let report = catalog.compile_implementation(&renamed).unwrap_err();

    assert!(report.diagnostics.iter().any(|finding| finding.code == crate::diagnostic::Code::DuplicateName));
}

/// The length of every array and the keys of every object, by pointer.
fn element_counts(pointer: &str, value: &Value, counts: &mut Vec<(String, usize)>) {
    match value {
        Value::Array(values) => {
            counts.push((pointer.to_owned(), values.len()));
            values
                .iter()
                .enumerate()
                .for_each(|(index, value)| element_counts(&format!("{pointer}/{index}"), value, counts));
        }
        Value::Object(map) => {
            counts.push((pointer.to_owned(), map.len()));
            map.iter().for_each(|(key, value)| element_counts(&format!("{pointer}/{key}"), value, counts));
        }
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
    }
}

/// Each element of a source file is one element of the document, or the compile fails. A compile
/// that dropped an instruction, an account, a step, or an outcome would show as a shorter array.
#[test]
fn decompile_keeps_the_count_of_every_element() {
    let tree = compile_tree();

    for Decompiled { definition, json } in tree.decompiled() {
        let source = without_dropped_keys(&serde_json::from_str::<Value>(&definition.text).unwrap(), true);
        let (mut source_counts, mut decompiled_counts) = (Vec::new(), Vec::new());
        element_counts("", &source, &mut source_counts);
        element_counts("", &json, &mut decompiled_counts);

        for (pointer, count) in source_counts.iter().filter(|(pointer, _)| !pointer.is_empty()) {
            let decompiled = decompiled_counts.iter().find(|(other, _)| other == pointer).map(|(_, count)| *count);

            if let Some(decompiled) = decompiled {
                assert_eq!(decompiled, *count, "{} {pointer} holds {count} elements in the source", definition.path);
            }
        }

        let arrays =
            source_counts.iter().filter(|(pointer, _)| pointer.ends_with("instructions") || pointer.ends_with("steps"));
        for (pointer, count) in arrays {
            let decompiled = decompiled_counts.iter().find(|(other, _)| other == pointer).map(|(_, count)| *count);
            assert_eq!(decompiled, Some(*count), "{} {pointer}", definition.path);
        }
    }
}
