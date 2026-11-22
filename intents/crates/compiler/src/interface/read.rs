use sdp_intents_spec::wire::{InputV1, PostConditionV1, ValueRefV1, INTERFACE_READ, INTERFACE_SETTLES_LATER};
use sdp_intents_spec::{BaseType, ValueType};
use serde_json::Value;

use crate::catalog::Catalog;
use crate::diagnostic::{Code, Diagnostic};
use crate::encoding::Shape;
use crate::envelope::{check_stated_spec, read_envelope, reported, root};
use crate::id::Id;
use crate::limits;
use crate::post_condition::{read_post_condition, Output};
use crate::reader::{Node, Object, Sink};
use crate::reference::{parse_value, ValueText};
use crate::scope::{Allowed, Field, Names, Schema};
use crate::template::compile_template;
use crate::value_type::read_value_type;

use super::{
    check_unique, AmountDisplay, Build, CompiledInterface, Document, InputDraft, OutputDraft, Parts, Suggestion,
    PLACEHOLDER,
};

impl Build {
    pub(super) fn interface(&mut self, value: &Value, catalog: &Catalog) -> Option<CompiledInterface> {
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
        self.check_schema(&pointer, &schema, &inputs, &post_conditions);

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
            suggestions: suggestions.as_ref(),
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

    pub(super) fn check_schema(
        &mut self,
        pointer: &str,
        schema: &Schema,
        inputs: &[InputV1],
        post_conditions: &[PostConditionV1],
    ) {
        limits::check(&mut self.sink, pointer, "inputs", inputs.len(), limits::INPUTS);
        limits::check(&mut self.sink, pointer, "outputs", schema.outputs.len(), limits::OUTPUTS);
        limits::check(&mut self.sink, pointer, "post conditions", post_conditions.len(), limits::POST_CONDITIONS);

        limits::check(&mut self.sink, pointer, "landed outputs", schema.landed.len(), limits::OUTPUTS);
    }

    /// `"solana.org/tokens"`: the organization that owns the list, and its name.
    pub(super) fn suggestions(&mut self, node: &Node<'_>, catalog: &Catalog) -> Option<Suggestion> {
        let id = reported(Id::parse(node.str(&mut self.sink)?), node, &mut self.sink)?;
        let Some(owner) = catalog.publisher(&id.organization) else {
            self.sink.push(Diagnostic::new(
                Code::UnknownPublisher,
                &node.pointer,
                format!("the organization `{}` has no address", id.organization),
            ));
            return None;
        };

        Some(Suggestion { owner: owner.0, name: id.name })
    }

    pub(super) fn inputs<'v>(&mut self, object: &mut Object<'v>) -> Vec<InputDraft<'v>> {
        let nodes = object.required("inputs", &mut self.sink).and_then(|inputs| inputs.array(&mut self.sink));
        let drafts: Vec<InputDraft<'v>> =
            nodes.unwrap_or_default().iter().filter_map(|input| read_input(input, &mut self.sink)).collect();

        check_unique(drafts.iter().map(|draft| (draft.field.name.as_str(), &draft.name_node)), &mut self.sink);
        drafts
    }

    /// `outputs` or `landedOutputs`, which share one form.
    pub(super) fn outputs<'v>(&mut self, object: &mut Object<'v>, key: &str) -> Vec<OutputDraft<'v>> {
        let nodes = object.field(key).and_then(|outputs| outputs.array(&mut self.sink)).unwrap_or_default();
        let outputs: Vec<OutputDraft<'v>> =
            nodes.iter().filter_map(|output| read_output(output, &mut self.sink)).collect();

        check_unique(outputs.iter().map(|output| output.field.name.as_str()).zip(nodes.iter()), &mut self.sink);
        outputs
    }

    /// The mint of each draft's `amount` display, or the default for none.
    pub(super) fn amount_mints(&mut self, drafts: &[OutputDraft<'_>], names: &Names<'_>) -> Vec<ValueRefV1> {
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
    pub(super) fn check_landed(&mut self, pointer: &str, schema: &Schema) {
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

    pub(super) fn post_conditions(&mut self, object: &mut Object<'_>, names: &Names<'_>) -> Vec<PostConditionV1> {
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
    pub(super) fn settlement(&mut self, object: &mut Object<'_>) -> u8 {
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
    pub(super) fn check_read(
        &mut self,
        pointer: &str,
        drafts: &[InputDraft<'_>],
        schema: &Schema,
        flags: u8,
        conditions: usize,
    ) {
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

    pub(super) fn encode_input(&mut self, draft: &InputDraft<'_>, names: &Names<'_>) -> InputV1 {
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
