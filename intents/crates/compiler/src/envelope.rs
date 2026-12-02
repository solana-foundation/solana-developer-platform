//! The keys that every document starts with: `spec`, `kind`, `id`, and `version`.

use sdp_intents_spec::wire::{DocumentIdV1, SemverV1};
use serde_json::Value;

use crate::catalog::Catalog;
use crate::diagnostic::{Code, Diagnostic, Report, SyntaxError};
use crate::id::{parse_version, Id};
use crate::reader::{list, Node, Object, Sink};

pub const SPEC: &str = "sdp-intents@1.0";
/// Spec 1.1 adds the flow recipe (`DESIGN.md`, 4.19), the shielded recipe's extension, and the
/// circuit document (4.17). A document that uses any of them states 1.1.
pub const SPEC_1_1: &str = "sdp-intents@1.1";
/// Spec 1.2 adds an implementation's names (`DESIGN.md`, 4.5).
pub const SPEC_1_2: &str = "sdp-intents@1.2";
/// Spec 1.3 adds landed outputs, event layouts, event conditions, and a flow's outcomes (4.1, 4.19).
pub const SPEC_1_3: &str = "sdp-intents@1.3";
/// Spec 1.4 adds the suggestions of an interface's inputs (4.5).
pub const SPEC_1_4: &str = "sdp-intents@1.4";
/// Spec 1.5 adds whether a program recipe's build is stable (4.7.1).
pub const SPEC_1_5: &str = "sdp-intents@1.5";

/// The `spec` of a document whose fields need minor version `minor`.
pub fn spec_of_minor(minor: u8) -> &'static str {
    match minor {
        0 => SPEC,
        1 => SPEC_1_1,
        2 => SPEC_1_2,
        3 => SPEC_1_3,
        4 => SPEC_1_4,
        _ => SPEC_1_5,
    }
}

pub struct Envelope {
    pub spec: Option<String>,
    pub id: Id,
    pub version: SemverV1,
    pub document_id: DocumentIdV1,
}

/// Adds a finding when a document states a spec other than `wanted`, the lowest that holds its fields.
pub fn check_stated_spec(envelope: Option<&Envelope>, wanted: &str, kind: &str, pointer: &str, sink: &mut Sink) {
    let Some(spec) = envelope.and_then(|envelope| envelope.spec.as_deref()) else { return };

    if spec != wanted {
        sink.push(Diagnostic::new(
            Code::InvalidValue,
            &format!("{pointer}/spec"),
            format!("this {kind} states `{wanted}`"),
        ));
    }
}

/// Parses JSON text. A syntax error becomes a report with the line and column that `serde_json`
/// gives.
pub fn parse_json(text: &str) -> Result<Value, Report> {
    serde_json::from_str(text).map_err(|error| Report {
        diagnostics: Vec::new(),
        syntax: Some(SyntaxError { line: error.line(), column: error.column(), message: error.to_string() }),
    })
}

/// `index` holds the registry settings of the definitions tree, such as the approvals, which the
/// CLI reads. They are not part of the document.
pub fn read_envelope(object: &mut Object<'_>, kind: &str, catalog: &Catalog, sink: &mut Sink) -> Option<Envelope> {
    object.field("name");
    object.field("index");
    let spec = read_kind(object, kind, sink);

    let id = object.required("id", sink).and_then(|node| reported(Id::parse(node.str(sink)?), &node, sink));
    let version =
        object.required("version", sink).and_then(|node| reported(parse_version(node.str(sink)?), &node, sink));

    let id = id?;
    let version = version?;
    let Some(publisher) = catalog.publisher(&id.organization) else {
        sink.push(
            Diagnostic::new(
                Code::UnknownPublisher,
                &format!("{}/id", object.pointer()),
                format!("the organization `{}` has no address", id.organization),
            )
            .help(format!("the known organizations are {}", list(&catalog.publisher_names()))),
        );

        return None;
    };

    Some(Envelope { spec, document_id: id.document_id(publisher, version), id, version })
}

/// Checks `spec` and `kind`, which every document has, and returns the spec.
pub fn read_kind(object: &mut Object<'_>, kind: &str, sink: &mut Sink) -> Option<String> {
    let spec = object.required("spec", sink).and_then(|spec| {
        let text = spec.str(sink)?;

        if ![SPEC, SPEC_1_1, SPEC_1_2, SPEC_1_3, SPEC_1_4, SPEC_1_5].contains(&text) {
            sink.push(
                Diagnostic::new(Code::InvalidValue, &spec.pointer, format!("expected `{SPEC}`, found `{text}`"))
                    .help("this compiler reads spec versions 1.0, 1.1, 1.2, 1.3, 1.4, and 1.5"),
            );
        }

        Some(text.to_owned())
    });

    if let Some(kind_node) = object.required("kind", sink) {
        expect_text(&kind_node, kind, sink, "a file holds one document, of the kind that its folder names");
    }

    spec
}

/// Turns a parser's error into a finding at `node`.
pub fn reported<T>(result: Result<T, String>, node: &Node<'_>, sink: &mut Sink) -> Option<T> {
    result.map_err(|reason| sink.push(Diagnostic::new(Code::InvalidValue, &node.pointer, reason))).ok()
}

fn expect_text(node: &Node<'_>, expected: &str, sink: &mut Sink, help: &str) {
    if let Some(text) = node.str(sink) {
        if text != expected {
            sink.push(
                Diagnostic::new(Code::InvalidValue, &node.pointer, format!("expected `{expected}`, found `{text}`"))
                    .help(help),
            );
        }
    }
}

/// Wraps the root of a document.
pub fn root<'v>(value: &'v Value, sink: &mut Sink) -> Option<Object<'v>> {
    Node::root(value).object(sink)
}
