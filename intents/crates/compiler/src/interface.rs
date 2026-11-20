//! Compiles an interface: its inputs and outputs, its display, and its post conditions.

use sdp_intents_spec::wire::{
    DocumentIdV1, DocumentKind, InputKindV1, InputV1, InterfaceDocV1, InterfaceExtensionV1, InterfaceLandedV1,
    InterfaceSuggestionsV1, LandedOutputV1, LiteralV1, OutputV1, PostConditionV1, SemverV1, ValueRefV1, INTERFACE_READ,
    INTERFACE_SETTLES_LATER,
};
use sdp_intents_spec::{Address, BaseType, Interface, ValueType};
use serde_json::Value;

use crate::catalog::Catalog;
use crate::diagnostic::{Code, Diagnostic, Report};
use crate::encoding::Shape;
use crate::envelope::{
    check_stated_spec, parse_json, read_envelope, reported, root, Envelope, SPEC, SPEC_1_1, SPEC_1_3, SPEC_1_4,
};
use crate::id::Id;
use crate::limits;
use crate::post_condition::{read_post_condition, Output};
use crate::reader::{Node, Object, Sink};
use crate::reference::{parse_value, ValueText};
use crate::scope::{Allowed, Field, Names, Schema};
use crate::template::compile_template;
use crate::value_type::read_value_type;
use crate::writer::{AddressTable, Pool, Writer};

/// An interface in binary form, with the schema that its implementations compile against.
#[derive(Clone, Debug)]
pub struct CompiledInterface {
    pub id: Id,
    pub version: SemverV1,
    pub document_id: DocumentIdV1,
    pub(crate) schema: Schema,
    pub bytes: Vec<u8>,
}

pub(crate) fn compile_interface(text: &str, catalog: &Catalog) -> Result<CompiledInterface, Report> {
    let value = parse_json(text)?;
    let mut build = Build::default();
    let compiled = build.interface(&value, catalog);

    build.sink.into_result(compiled)
}

/// An input as JSON states it. The mint of its amount display is resolved once every input and
/// output is known.
struct InputDraft<'v> {
    field: Field,
    name_node: Node<'v>,
    signer: bool,
    amount_mint: Option<Node<'v>>,
    /// The kind of entry of the interface's suggestions that the input takes, such as `mint`.
    label_kind: Option<String>,
    /// The input's type has a finding. The draft keeps its place, so later inputs keep their
    /// indexes, and references to it add no second finding.
    failed: bool,
}

/// An output as JSON states it. The mint of its amount display is resolved once every input and
/// output is known.
struct OutputDraft<'v> {
    field: Field,
    display: Option<AmountDisplay<'v>>,
}

struct AmountDisplay<'v> {
    /// Where the output's name is, for a finding about its type.
    name_pointer: String,
    mint: Node<'v>,
}

/// Stands in for the type of an input whose type has a finding. No document is written with it.
const PLACEHOLDER: ValueType = ValueType { base: BaseType::Bytes, array: false };

#[derive(Default)]
struct Build {
    sink: Sink,
    pool: Pool,
    addresses: AddressTable,
}

impl Build {
    fn interface(&mut self, value: &Value, catalog: &Catalog) -> Option<CompiledInterface> {
        let mut object = root(value, &mut self.sink)?;
        let envelope = read_envelope(&mut object, "interface", catalog, &mut self.sink);

        let drafts = self.inputs(&mut object);
        let output_drafts = self.outputs(&mut object, "outputs");
        let landed_drafts = self.outputs(&mut object, "landedOutputs");
        let outputs: Vec<Field> = output_drafts.iter().map(|draft| draft.field.clone()).collect();
        let landed: Vec<Field> = landed_drafts.iter().map(|draft| draft.field.clone()).collect();
        let read = object.field("read").and_then(|read| read.bool(&mut self.sink)).unwrap_or(false);
        let suggestions = object.field("suggestions").and_then(|node| self.suggestions(&node, catalog));
        let schema = Schema { inputs: drafts.iter().map(|draft| draft.field.clone()).collect(), outputs, landed, read };
        let failed: Vec<String> =
            drafts.iter().filter(|draft| draft.failed).map(|draft| draft.field.name.clone()).collect();
        let names = Names {
            failed: &failed,
            ..Names::new(&schema, &[], Allowed { payers: false, accounts: false, builder: false })
        };

        let display = object
            .required("display", &mut self.sink)
            .and_then(|display| compile_template(&display, &names, &mut self.sink));
        let inputs: Vec<InputV1> = drafts.iter().map(|draft| self.encode_input(draft, &names)).collect();
        let output_mints = self.amount_mints(&output_drafts, &names);
        let landed_mints = self.amount_mints(&landed_drafts, &names);
        let post_conditions = self.post_conditions(&mut object, &names);
        let flags = self.settlement(&mut object) | if read { INTERFACE_READ } else { 0 };

        let pointer = object.pointer().to_owned();

        if read {
            self.check_read(&pointer, &drafts, &schema, flags, post_conditions.len());
        }

        self.check_landed(&pointer, &schema);
        object.finish(&mut self.sink);
        limits::check(&mut self.sink, &pointer, "inputs", inputs.len(), limits::INPUTS);
        limits::check(&mut self.sink, &pointer, "outputs", schema.outputs.len(), limits::OUTPUTS);
        limits::check(&mut self.sink, &pointer, "post conditions", post_conditions.len(), limits::POST_CONDITIONS);

        limits::check(&mut self.sink, &pointer, "landed outputs", schema.landed.len(), limits::OUTPUTS);

        let displays_outputs = output_mints.iter().any(|mint| *mint != ValueRefV1::default());
        let input_kinds: Vec<(u8, String)> =
            drafts.iter().zip(0u8..).filter_map(|(draft, index)| Some((index, draft.label_kind.clone()?))).collect();
        let parts = Parts {
            displays_outputs,
            lands: !schema.landed.is_empty(),
            suggests: suggestions.is_some() || !input_kinds.is_empty(),
        };
        check_stated_spec(envelope.as_ref(), parts.spec(), "interface", &pointer, &mut self.sink);

        let envelope = envelope?;
        let display = display?;

        if !self.sink.is_empty() {
            return None;
        }

        let document = Document {
            display: &display,
            inputs: &inputs,
            outputs: &schema.outputs,
            output_mints: &output_mints,
            landed: &schema.landed,
            landed_mints: &landed_mints,
            post_conditions: &post_conditions,
            flags,
            suggestions: suggestions.as_ref().map(|(owner, name)| (*owner, name.as_str())),
            input_kinds: &input_kinds,
        };
        let bytes = self.write(&envelope, document)?;

        Some(CompiledInterface {
            id: envelope.id,
            version: envelope.version,
            document_id: envelope.document_id,
            schema,
            bytes,
        })
    }

    /// `"solana.org/tokens"`: the organization that owns the list, and its name.
    fn suggestions(&mut self, node: &Node<'_>, catalog: &Catalog) -> Option<([u8; 32], String)> {
        let id = reported(Id::parse(node.str(&mut self.sink)?), node, &mut self.sink)?;
        let Some(owner) = catalog.publisher(&id.organization) else {
            self.sink.push(Diagnostic::new(
                Code::UnknownPublisher,
                &node.pointer,
                format!("the organization `{}` has no address", id.organization),
            ));
            return None;
        };

        Some((owner.0, id.name))
    }

    fn inputs<'v>(&mut self, object: &mut Object<'v>) -> Vec<InputDraft<'v>> {
        let nodes = object.required("inputs", &mut self.sink).and_then(|inputs| inputs.array(&mut self.sink));
        let drafts: Vec<InputDraft<'v>> =
            nodes.unwrap_or_default().iter().filter_map(|input| read_input(input, &mut self.sink)).collect();

        check_unique(drafts.iter().map(|draft| (draft.field.name.as_str(), &draft.name_node)), &mut self.sink);
        drafts
    }

    /// `outputs` or `landedOutputs`, which share one form.
    fn outputs<'v>(&mut self, object: &mut Object<'v>, key: &str) -> Vec<OutputDraft<'v>> {
        let nodes = object.field(key).and_then(|outputs| outputs.array(&mut self.sink)).unwrap_or_default();
        let outputs: Vec<OutputDraft<'v>> =
            nodes.iter().filter_map(|output| read_output(output, &mut self.sink)).collect();

        check_unique(outputs.iter().map(|output| output.field.name.as_str()).zip(nodes.iter()), &mut self.sink);
        outputs
    }

    /// The mint of each draft's `amount` display, or the default for none.
    fn amount_mints(&mut self, drafts: &[OutputDraft<'_>], names: &Names<'_>) -> Vec<ValueRefV1> {
        drafts
            .iter()
            .map(|draft| {
                let Some(display) = &draft.display else { return ValueRefV1::default() };
                let value_type = draft.field.shape.value_type;
                let resolved =
                    resolve_amount_mint(value_type, &display.name_pointer, &display.mint, names, &mut self.sink);

                resolved.unwrap_or_default()
            })
            .collect()
    }

    /// A landed output is a scalar of fixed size that a read never reports, and its name differs from
    /// every output's, so a reference names one value.
    fn check_landed(&mut self, pointer: &str, schema: &Schema) {
        let shared = schema.landed.iter().find(|landed| schema.outputs.iter().any(|output| output.name == landed.name));
        let unfixed = schema.landed.iter().find(|landed| landed.shape.value_type.fixed_len().is_none());
        let findings = [
            (schema.read && !schema.landed.is_empty(), "a read interface lands nothing".to_owned()),
            (shared.is_some(), format!("`{}` is an output and a landed output", shared.map_or("", |field| &field.name))),
            (
                unfixed.is_some(),
                format!(
                    "the landed output `{}` has no fixed size. A landed output is an integer, a bool, an address, or a mint",
                    unfixed.map_or("", |field| &field.name)
                ),
            ),
        ];

        findings.into_iter().filter(|(fails, _)| *fails).for_each(|(_, message)| {
            self.sink.push(Diagnostic::new(Code::InvalidValue, &format!("{pointer}/landedOutputs"), message));
        });
    }

    fn post_conditions(&mut self, object: &mut Object<'_>, names: &Names<'_>) -> Vec<PostConditionV1> {
        let nodes =
            object.field("postConditions").and_then(|conditions| conditions.array(&mut self.sink)).unwrap_or_default();

        nodes
            .iter()
            .filter_map(|condition| {
                let output = Output { pool: &mut self.pool, addresses: &mut self.addresses };

                read_post_condition(condition, names, false, output, &mut self.sink)
            })
            .collect()
    }

    /// `"settlement": "async"` marks a request, which the provider settles after the transaction.
    /// `"atomic"` and no key mean that the transaction settles it.
    fn settlement(&mut self, object: &mut Object<'_>) -> u8 {
        let Some(node) = object.field("settlement") else {
            return 0;
        };

        match node.str(&mut self.sink) {
            Some("async") => INTERFACE_SETTLES_LATER,
            Some("atomic") | None => 0,
            Some(other) => {
                self.sink.push(
                    Diagnostic::new(Code::InvalidValue, &node.pointer, format!("`{other}` is not a settlement"))
                        .help("the settlements are `atomic` and `async`"),
                );
                0
            }
        }
    }

    /// A read moves nothing and no one signs it. Its outputs are what it reads.
    fn check_read(&mut self, pointer: &str, drafts: &[InputDraft<'_>], schema: &Schema, flags: u8, conditions: usize) {
        let intent_output = schema.outputs.iter().any(|output| output.shape.value_type.base == BaseType::Intent);
        let findings = [
            (conditions > 0, "postConditions", "a read interface has no postconditions, because a read moves nothing"),
            (flags & INTERFACE_SETTLES_LATER != 0, "settlement", "a read interface settles nothing"),
            (drafts.iter().any(|draft| draft.signer), "inputs", "no one signs a read, so no input is a signer"),
            (schema.outputs.is_empty(), "outputs", "a read interface needs at least one output: what it reads"),
            (intent_output, "outputs", "a read interface has no intent output"),
        ];

        findings.into_iter().filter(|(fails, ..)| *fails).for_each(|(_, key, message)| {
            self.sink.push(Diagnostic::new(Code::InvalidValue, &format!("{pointer}/{key}"), message));
        });
    }

    fn encode_input(&mut self, draft: &InputDraft<'_>, names: &Names<'_>) -> InputV1 {
        let value_type = draft.field.shape.value_type;
        let pointer = &draft.name_node.pointer;
        let amount_mint = draft
            .amount_mint
            .as_ref()
            .and_then(|mint| resolve_amount_mint(value_type, pointer, mint, names, &mut self.sink));

        InputV1::new(
            self.pool.add(draft.field.name.as_bytes()),
            draft.field.shape.value_type,
            draft.signer,
            draft.field.shape.optional,
            amount_mint.unwrap_or_default(),
        )
    }

    fn write(&mut self, envelope: &Envelope, document: Document<'_>) -> Option<Vec<u8>> {
        let name = self.pool.add(envelope.id.name.as_bytes());
        let display = self.pool.add(document.display);
        let outputs: Vec<OutputV1> = document
            .outputs
            .iter()
            .map(|output| OutputV1 {
                name: self.pool.add(output.name.as_bytes()),
                value_type: output.shape.value_type.into(),
            })
            .collect();
        limits::check(&mut self.sink, "", "bytes in the pool", self.pool.len(), limits::POOL_BYTES);

        let landed: Vec<LandedOutputV1> = document
            .landed
            .iter()
            .zip(document.landed_mints)
            .map(|(output, mint)| LandedOutputV1 {
                name: self.pool.add(output.name.as_bytes()),
                value_type: output.shape.value_type.into(),
                amount_mint: *mint,
            })
            .collect();
        limits::check(&mut self.sink, "", "bytes in the pool", self.pool.len(), limits::POOL_BYTES);

        // The pool is laid out once, so the suggestions' texts join it before the writer starts.
        let kinds: Vec<InputKindV1> = document
            .input_kinds
            .iter()
            .map(|(input, kind)| InputKindV1 { input: *input, kind: self.pool.add(kind.as_bytes()) })
            .collect();
        let suggestions = match document.suggestions {
            Some((owner, name)) => InterfaceSuggestionsV1 {
                owner: Address(owner),
                name: self.pool.add(name.as_bytes()),
                ..InterfaceSuggestionsV1::default()
            },
            None => InterfaceSuggestionsV1::default(),
        };
        limits::check(&mut self.sink, "", "bytes in the pool", self.pool.len(), limits::POOL_BYTES);

        let mut writer = Writer::new::<InterfaceDocV1>();
        let displays_outputs =
            !landed.is_empty() || document.output_mints.iter().any(|mint| *mint != ValueRefV1::default());
        let fixed = InterfaceDocV1 {
            id: envelope.document_id,
            name,
            display,
            inputs: writer.table(document.inputs),
            outputs: writer.table(&outputs),
            post_conditions: writer.table(document.post_conditions),
            addresses: writer.addresses(&self.addresses),
            literals: writer.table::<LiteralV1>(&[]),
            pool: writer.pool(&self.pool),
            flags: document.flags,
            ..InterfaceDocV1::default()
        };

        let suggests = document.suggestions.is_some() || !document.input_kinds.is_empty();

        if displays_outputs || suggests {
            let extension = InterfaceExtensionV1 { output_amount_mints: writer.table(document.output_mints) };
            writer.extension(&extension);
        }

        if !landed.is_empty() || suggests {
            let extension = InterfaceLandedV1 { landed_outputs: writer.table(&landed) };
            writer.landed(&extension);
        }

        if suggests {
            let fixed = InterfaceSuggestionsV1 { input_kinds: writer.table(&kinds), ..suggestions };
            writer.suggestions(&fixed);
        }

        let header = writer.header(DocumentKind::Interface);
        let bytes = limits::written(writer.finish(&InterfaceDocV1 { header, ..fixed }), &mut self.sink)?;
        limits::check(&mut self.sink, "", "bytes in the document", bytes.len(), limits::DOCUMENT_BYTES);

        match Interface::parse(&bytes) {
            Ok(interface) => limits::check_spec(sdp_intents_spec::limits::check_interface(&interface), &mut self.sink),
            Err(error) => self.sink.push(Diagnostic::new(
                Code::Internal,
                "",
                format!("the compiled interface does not parse: {error}"),
            )),
        }

        self.sink.is_empty().then_some(bytes)
    }
}

/// The parts of an interface that `write` lays out.
#[derive(Clone, Copy)]
struct Document<'d> {
    display: &'d [u8],
    inputs: &'d [InputV1],
    outputs: &'d [Field],
    /// The mint of each output's `amount` display, or the default for none.
    output_mints: &'d [ValueRefV1],
    landed: &'d [Field],
    landed_mints: &'d [ValueRefV1],
    post_conditions: &'d [PostConditionV1],
    flags: u8,
    /// The owner and the name of the labels list that suggests input values.
    suggestions: Option<([u8; 32], &'d str)>,
    /// The kind of each input that names one, by the input's index.
    input_kinds: &'d [(u8, String)],
}

fn read_input<'v>(node: &Node<'v>, sink: &mut Sink) -> Option<InputDraft<'v>> {
    let mut object = node.object(sink)?;
    let name_node = object.required("name", sink);
    let name = name_node.as_ref().and_then(|name| name.str(sink)).map(str::to_owned);
    let value_type =
        object.required("type", sink).and_then(|value_type| read_value_type(&value_type, sink)).map(stated);
    let signer = object.field("signer").and_then(|signer| signer.bool(sink)).unwrap_or(false);
    let optional = object.field("optional").and_then(|optional| optional.bool(sink)).unwrap_or(false);
    let amount_mint = object.field("display").and_then(|display| read_display(&display, sink));
    let label_kind = object.field("labelKind").and_then(|kind| {
        let text = kind.str(sink)?;
        let checked = sdp_intents_spec::labels::check_kind(text).map(|()| text.to_owned());

        checked.map_err(|error| sink.push(Diagnostic::new(Code::InvalidValue, &kind.pointer, error.to_string()))).ok()
    });
    object.finish(sink);

    Some(InputDraft {
        field: Field { name: name?, shape: Shape { value_type: value_type.unwrap_or(PLACEHOLDER), optional } },
        name_node: name_node?,
        signer,
        amount_mint,
        label_kind,
        failed: value_type.is_none(),
    })
}

/// An `intent` input is an intent that the signer states, and an `intent` output one that the
/// recipe's accounts hold.
fn stated(value_type: ValueType) -> ValueType {
    match value_type.base {
        BaseType::Intent => ValueType { base: BaseType::StatedIntent, ..value_type },
        BaseType::U8
        | BaseType::U16
        | BaseType::U32
        | BaseType::U64
        | BaseType::U128
        | BaseType::I8
        | BaseType::I16
        | BaseType::I32
        | BaseType::I64
        | BaseType::I128
        | BaseType::Bool
        | BaseType::Address
        | BaseType::Mint
        | BaseType::String
        | BaseType::Bytes
        | BaseType::StatedIntent => value_type,
    }
}

/// `{ "amount": { "mint": "{inputs.mint}" } }`.
fn read_display<'v>(node: &Node<'v>, sink: &mut Sink) -> Option<Node<'v>> {
    let mut display = node.object(sink)?;
    let amount = display.required("amount", sink);
    display.finish(sink);

    let mut amount = amount?.object(sink)?;
    let mint = amount.required("mint", sink);
    amount.finish(sink);

    mint
}

fn read_output<'v>(node: &Node<'v>, sink: &mut Sink) -> Option<OutputDraft<'v>> {
    let mut object = node.object(sink)?;
    let name_node = object.required("name", sink);
    let name = name_node.as_ref().and_then(|name| name.str(sink).map(str::to_owned));
    let value_type = object.required("type", sink).and_then(|value_type| read_value_type(&value_type, sink));
    let amount_mint = object.field("display").and_then(|display| read_display(&display, sink));
    object.finish(sink);

    let display = amount_mint.zip(name_node).map(|(mint, name)| AmountDisplay { name_pointer: name.pointer, mint });
    let field = Field { name: name?, shape: Shape { value_type: value_type?, optional: false } };

    Some(OutputDraft { field, display })
}

/// The display places the decimal point with the mint's decimals, so the input must be an
/// unsigned integer and the reference must name a mint.
fn resolve_amount_mint(
    value_type: ValueType,
    name_pointer: &str,
    mint: &Node<'_>,
    names: &Names<'_>,
    sink: &mut Sink,
) -> Option<ValueRefV1> {
    let reference = match parse_value(mint.str(sink)?) {
        Ok(ValueText::Reference(reference)) => reference,
        Ok(ValueText::Literal(_)) => {
            sink.push(
                Diagnostic::new(Code::InvalidValue, &mint.pointer, "the mint of an amount display must be a reference")
                    .help("name a mint input or output, such as `{inputs.mint}`"),
            );
            return None;
        }
        Err(reason) => {
            sink.push(Diagnostic::new(Code::BadTemplate, &mint.pointer, reason));
            return None;
        }
    };

    let resolved = names.resolve(reference, &mint.pointer, sink)?;

    if resolved.shape.value_type != (ValueType { base: BaseType::Mint, array: false }) {
        sink.push(Diagnostic::new(
            Code::InvalidValue,
            &mint.pointer,
            "the mint of an amount display must name a `mint`",
        ));
        return None;
    }

    if value_type.array || !value_type.base.is_unsigned() {
        sink.push(Diagnostic::new(Code::InvalidValue, name_pointer, "an amount display needs an unsigned integer"));
        return None;
    }

    Some(resolved.value)
}

/// Which later parts an interface writes, each of which needs a later spec.
#[derive(Clone, Copy)]
pub(crate) struct Parts {
    pub(crate) displays_outputs: bool,
    pub(crate) lands: bool,
    pub(crate) suggests: bool,
}

impl Parts {
    /// An interface with suggestions states spec 1.4, and one with landed outputs spec 1.3, which
    /// add them. One with an output display states spec 1.1, which adds the extension, and every
    /// other interface states 1.0.
    pub(crate) fn spec(self) -> &'static str {
        match self {
            Parts { suggests: true, .. } => SPEC_1_4,
            Parts { lands: true, .. } => SPEC_1_3,
            Parts { displays_outputs: true, .. } => SPEC_1_1,
            _ => SPEC,
        }
    }
}

/// Adds a finding for each name that an earlier entry already uses.
pub fn check_unique<'n, 'v: 'n>(names: impl Iterator<Item = (&'n str, &'n Node<'v>)>, sink: &mut Sink) {
    let mut seen: Vec<&str> = Vec::new();

    names.for_each(|(name, node)| {
        if seen.contains(&name) {
            sink.push(Diagnostic::new(
                Code::DuplicateName,
                &node.pointer,
                format!("the name `{name}` is already used"),
            ));
        }

        seen.push(name);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagnostic::Code;
    use crate::test_support::{edit, publishers, TOKEN_TRANSFER};

    #[test]
    fn compiles_token_transfer() {
        let compiled = compile_interface(TOKEN_TRANSFER, &publishers()).unwrap();
        let interface = Interface::parse(&compiled.bytes).unwrap();

        assert_eq!(interface.name().unwrap(), b"token.transfer");
        assert_eq!(interface.display().unwrap().as_bytes(), b"Send {i3} {i2} to {i1}");
        assert_eq!(interface.inputs().unwrap().len(), 5);
        assert_eq!(interface.post_conditions().unwrap().len(), 2);
        assert_eq!(
            compiled.schema.inputs.iter().map(|input| input.name.as_str()).collect::<Vec<_>>(),
            ["from", "to", "mint", "amount", "memo"]
        );
    }

    #[test]
    fn suggests_a_value_type_for_a_typo() {
        let text = edit(TOKEN_TRANSFER, r#""type": "mint""#, r#""type": "mnit""#);
        let report = compile_interface(&text, &publishers()).unwrap_err();

        assert_eq!(report.codes(), [Code::InvalidValue]);
        assert!(report.render("token.transfer/1.0.0.json", &text).contains("did you mean `mint`?"));
    }

    #[test]
    fn an_amount_display_must_name_a_mint() {
        let text = edit(TOKEN_TRANSFER, r#""mint": "{inputs.mint}" } }"#, r#""mint": "{inputs.to}" } }"#);
        let report = compile_interface(&text, &publishers()).unwrap_err();

        assert_eq!(report.diagnostics.first().unwrap().pointer, "/inputs/3/display/amount/mint");
    }

    #[test]
    fn an_interface_cannot_state_invokes_only() {
        let text =
            edit(TOKEN_TRANSFER, r#"{ "noOtherOutflows": { "from": "{inputs.from}" },"#, r#"{ "invokesOnly": [],"#);
        let report = compile_interface(&text, &publishers()).unwrap_err();

        assert_eq!(report.codes(), [Code::InvalidValue]);
    }
}
