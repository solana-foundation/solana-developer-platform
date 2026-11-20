//! Compiles a template to its binary text: each reference becomes a position, such as `{i3}` for
//! input 3, and literal braces stay escaped. `sdp_intents_spec::template` owns the placeholder
//! grammar, so the compiler writes each placeholder through it.

use sdp_intents_spec::text::signable_value;
use sdp_intents_spec::Placeholder;

use crate::diagnostic::{Code, Diagnostic};
use crate::limits;
use crate::reader::{Node, Sink};
use crate::reference::{parse_template, Scope, TemplatePart};
use crate::scope::Names;

pub fn compile_template(node: &Node<'_>, names: &Names<'_>, sink: &mut Sink) -> Option<Vec<u8>> {
    let text = node.str(sink)?;
    let parts = match parse_template(text) {
        Ok(parts) => parts,
        Err(reason) => {
            sink.push(Diagnostic::new(Code::BadTemplate, &node.pointer, reason));

            return None;
        }
    };

    // Resolve every part before joining them, so that each unknown reference gets a finding.
    let compiled: Option<String> = parts
        .iter()
        .map(|part| match part {
            TemplatePart::Text(text) if !signable_value(text.as_bytes()) || text.contains('|') => {
                sink.push(
                    Diagnostic::new(Code::BadTemplate, &node.pointer, "a template's text is printable ASCII")
                        .help("a signer reads it, so it holds no line break, no character outside ASCII, and no `|`"),
                );
                None
            }
            TemplatePart::Text(text) => Some(text.replace('{', "{{").replace('}', "}}")),
            TemplatePart::Reference(reference) if reference.scope == Scope::Event && names.event.is_some() => {
                names.event_placeholder(reference.name, &node.pointer, sink)
            }
            TemplatePart::Reference(reference) if reference.scope == Scope::Landed && !names.landed.is_empty() => {
                names.landed_placeholder(reference.name, &node.pointer, sink)
            }
            TemplatePart::Reference(reference) => {
                let resolved = names.resolve(*reference, &node.pointer, sink)?;

                match sdp_intents_spec::ValueRef::try_from(resolved.value).and_then(Placeholder::try_from) {
                    Ok(placeholder) => Some(placeholder.to_string()),
                    Err(_) => {
                        sink.push(
                            Diagnostic::new(
                                Code::ReferenceNotAllowed,
                                &node.pointer,
                                format!("a template cannot print `{}`", reference.name),
                            )
                            .help("a template prints an input, an output, a payer, or an account"),
                        );
                        None
                    }
                }
            }
        })
        .collect::<Vec<_>>()
        .into_iter()
        .collect();

    let compiled = compiled?.into_bytes();
    limits::check(sink, &node.pointer, "bytes in the compiled template", compiled.len(), limits::TEMPLATE_BYTES);

    Some(compiled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::encoding::Shape;
    use crate::scope::{Allowed, Field, Schema};
    use sdp_intents_spec::{BaseType, ValueType};
    use serde_json::json;

    #[test]
    fn rewrites_references_to_positions() {
        let field = |name: &str| Field {
            name: name.to_owned(),
            shape: Shape { value_type: ValueType { base: BaseType::Address, array: false }, optional: false },
        };
        let schema =
            Schema { inputs: vec![field("from"), field("to")], outputs: Vec::new(), landed: Vec::new(), read: false };
        let names = Names::new(&schema, &[], Allowed { payers: false, accounts: false, builder: false });
        let mut sink = Sink::default();

        let value = json!("Send to {inputs.to} {{not a reference}}");
        let compiled = compile_template(&Node::root(&value), &names, &mut sink).unwrap();

        assert_eq!(compiled, b"Send to {i1} {{not a reference}}".to_vec());
        assert!(sink.is_empty());
    }

    fn compiled_codes(template: &str) -> Vec<Code> {
        let address = |name: &str| Field {
            name: name.to_owned(),
            shape: Shape { value_type: ValueType { base: BaseType::Address, array: false }, optional: false },
        };
        let stated = Field {
            name: "transaction".to_owned(),
            shape: Shape { value_type: ValueType { base: BaseType::StatedIntent, array: false }, optional: false },
        };
        let schema =
            Schema { inputs: vec![address("to"), stated], outputs: Vec::new(), landed: Vec::new(), read: false };
        let names = Names::new(&schema, &[], Allowed { payers: false, accounts: false, builder: false });
        let mut sink = Sink::default();
        let value = json!(template);
        let compiled = compile_template(&Node::root(&value), &names, &mut sink);

        assert_eq!(compiled.is_none(), !sink.is_empty());
        sink.into_result(Some(())).err().map(|report| report.codes()).unwrap_or_default()
    }

    /// A stated intent's interface is a version account, which no placeholder prints. Before the
    /// placeholder had one owner, it compiled to `{a1}`, which prints account 1.
    #[test]
    fn a_template_refuses_a_value_that_it_cannot_print() {
        assert_eq!(compiled_codes("under {inputs.transaction.interface}"), [Code::ReferenceNotAllowed]);
        assert_eq!(compiled_codes("under {inputs.transaction.implementation}"), [Code::ReferenceNotAllowed]);
        assert!(compiled_codes("to {inputs.to}").is_empty());
    }

    #[test]
    fn a_template_refuses_text_that_can_forge_a_message() {
        for text in ["to {inputs.to}\n\nmore", "to {inputs.to} || checked onchain", "pay \u{202e}{inputs.to}"] {
            assert_eq!(compiled_codes(text), [Code::BadTemplate], "{text}");
        }
    }
}
