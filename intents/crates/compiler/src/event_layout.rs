//! The borsh layout of an Anchor event, as an implementation's `events` states it:
//! `{ "<Name>": { "program": "…", "fields": [["name", "type"], …] } }`. A type is a scalar name,
//! such as `"u64"` or `"address"`, or `{ "array": [<type>, <length>] }`, `{ "option": <type> }`,
//! `{ "vec": <type> }`, or `{ "struct": [["name", "type"], …] }`.

use sha2::{Digest, Sha256};

use sdp_intents_spec::wire::{EventFieldV1, EventTypeV1, EventV1, RangeV1, ValueRefV1};
use sdp_intents_spec::{BaseType, EventType};

use crate::diagnostic::{Code, Diagnostic};
use crate::reader::{list, Node, Sink};
use crate::writer::Pool;

const SCALARS: [(&str, BaseType); 14] = [
    ("u8", BaseType::U8),
    ("u16", BaseType::U16),
    ("u32", BaseType::U32),
    ("u64", BaseType::U64),
    ("u128", BaseType::U128),
    ("i8", BaseType::I8),
    ("i16", BaseType::I16),
    ("i32", BaseType::I32),
    ("i64", BaseType::I64),
    ("i128", BaseType::I128),
    ("bool", BaseType::Bool),
    ("address", BaseType::Address),
    ("string", BaseType::String),
    ("bytes", BaseType::Bytes),
];
const COMPOSITES: [&str; 4] = ["array", "option", "vec", "struct"];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EventLayout {
    pub name: String,
    pub program: ValueRefV1,
    pub discriminator: [u8; 8],
    pub fields: Vec<EventField>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EventField {
    pub name: String,
    pub field_type: FieldType,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FieldType {
    Scalar(BaseType),
    Array(Box<FieldType>, u16),
    Option(Box<FieldType>),
    Vec(Box<FieldType>),
    Struct(Vec<EventField>),
}

/// The tables of every event layout, which the document holds in its landed part.
#[derive(Debug, Default)]
pub struct EventTables {
    pub events: Vec<EventV1>,
    pub fields: Vec<EventFieldV1>,
    pub types: Vec<EventTypeV1>,
}

/// Anchor's event discriminator: the first 8 bytes of SHA-256 of `event:<Name>`.
pub fn discriminator(name: &str) -> [u8; 8] {
    let digest = Sha256::digest(format!("event:{name}").as_bytes());
    let mut discriminator = [0u8; 8];
    discriminator.copy_from_slice(digest.get(..8).unwrap_or_default());

    discriminator
}

impl EventLayout {
    /// The scalar type of the field that `path`, such as `amounts.shares`, names. A path steps only
    /// into structs, because the position of an element of a vec is not known before it lands.
    pub fn path_type(&self, path: &str) -> Result<BaseType, String> {
        let mut fields = &self.fields;
        let mut segments = path.split('.').peekable();

        while let Some(segment) = segments.next() {
            let Some(field) = fields.iter().find(|field| field.name == segment) else {
                let known: Vec<&str> = fields.iter().map(|field| field.name.as_str()).collect();

                return Err(format!(
                    "`{path}` names no field of `{}`: `{segment}` is not one of {}",
                    self.name,
                    list(&known)
                ));
            };

            match (&field.field_type, segments.peek()) {
                (FieldType::Scalar(base), None) => return Ok(*base),
                (FieldType::Struct(inner), Some(_)) => fields = inner,
                (FieldType::Struct(_), None) => return Err(format!("`{path}` is a struct. Name one of its fields.")),
                (_, _) => {
                    return Err(format!("`{path}` steps into `{segment}`, which is not a struct. A path names a scalar through structs only."))
                }
            }
        }

        Err(format!("`{path}` is empty"))
    }
}

/// `"fields": [["name", "type"], …]`, with each name once.
pub fn read_fields(node: &Node<'_>, sink: &mut Sink) -> Option<Vec<EventField>> {
    let entries = node.array(sink)?;
    let fields: Vec<Option<EventField>> = entries.iter().map(|entry| read_field(entry, sink)).collect();
    let fields: Vec<EventField> = fields.into_iter().collect::<Option<_>>()?;

    let repeated = fields
        .iter()
        .enumerate()
        .find(|(position, field)| fields.iter().take(*position).any(|earlier| earlier.name == field.name));

    if let Some((position, field)) = repeated {
        sink.push(Diagnostic::new(
            Code::DuplicateName,
            &format!("{}/{position}", node.pointer),
            format!("another field is named `{}`", field.name),
        ));

        return None;
    }

    Some(fields)
}

fn read_field(node: &Node<'_>, sink: &mut Sink) -> Option<EventField> {
    let pair = node.array(sink)?;
    let [name, field_type] = pair.as_slice() else {
        sink.push(Diagnostic::new(Code::WrongType, &node.pointer, "a field is `[\"name\", <type>]`"));
        return None;
    };
    let name = name.str(sink)?;

    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        sink.push(Diagnostic::new(Code::InvalidValue, &node.pointer, format!("`{name}` is not a field name")));
        return None;
    }

    Some(EventField { name: name.to_owned(), field_type: read_type(field_type, sink)? })
}

fn read_type(node: &Node<'_>, sink: &mut Sink) -> Option<FieldType> {
    if let Some(text) = node.value.as_str() {
        let scalar = SCALARS.iter().find(|(name, _)| *name == text).map(|(_, base)| FieldType::Scalar(*base));

        if scalar.is_none() {
            let names: Vec<&str> = SCALARS.iter().map(|(name, _)| *name).chain(COMPOSITES).collect();
            sink.push(
                Diagnostic::new(Code::InvalidValue, &node.pointer, format!("`{text}` is not an event field type"))
                    .help(format!("the types are {}", list(&names))),
            );
        }

        return scalar;
    }

    let mut object = node.object(sink)?;
    let Some(kind) = object.only_key_outside(&[]).filter(|key| COMPOSITES.contains(key)) else {
        sink.push(
            Diagnostic::new(Code::InvalidValue, object.pointer(), "a composite type names one kind")
                .help(format!("the kinds are {}", list(&COMPOSITES))),
        );
        return None;
    };
    let body = object.required(kind, sink)?;
    object.finish(sink);

    match kind {
        "option" => read_type(&body, sink).map(|element| FieldType::Option(Box::new(element))),
        "vec" => read_type(&body, sink).map(|element| FieldType::Vec(Box::new(element))),
        "struct" => read_fields(&body, sink).map(FieldType::Struct),
        _ => read_array(&body, sink),
    }
}

/// `[<type>, <length>]`.
fn read_array(node: &Node<'_>, sink: &mut Sink) -> Option<FieldType> {
    let pair = node.array(sink)?;
    let [element, length] = pair.as_slice() else {
        sink.push(Diagnostic::new(Code::WrongType, &node.pointer, "an array is `[<type>, <length>]`"));
        return None;
    };
    let Some(length) = length.value.as_u64().and_then(|length| u16::try_from(length).ok()) else {
        sink.push(Diagnostic::new(Code::InvalidValue, &length.pointer, "an array's length is a number up to 65535"));
        return None;
    };

    Some(FieldType::Array(Box::new(read_type(element, sink)?), length))
}

impl EventTables {
    /// Adds an event. Each type is added after the types that it names, so that no layout loops.
    pub fn add(&mut self, event: &EventLayout, pool: &mut Pool) -> Option<()> {
        let fields = self.add_fields(&event.fields, pool)?;

        self.events.push(EventV1 {
            name: pool.add(event.name.as_bytes()),
            program: event.program,
            discriminator: event.discriminator,
            fields,
        });

        Some(())
    }

    fn add_fields(&mut self, fields: &[EventField], pool: &mut Pool) -> Option<RangeV1> {
        let types: Vec<u8> =
            fields.iter().map(|field| self.add_type(&field.field_type, pool)).collect::<Option<_>>()?;
        let first = u8::try_from(self.fields.len()).ok()?;

        self.fields.extend(
            fields
                .iter()
                .zip(types)
                .map(|(field, field_type)| EventFieldV1 { name: pool.add(field.name.as_bytes()), field_type }),
        );

        Some(RangeV1 { first, count: u8::try_from(fields.len()).ok()? })
    }

    /// The index of `field_type`, which an equal type already in the table shares.
    fn add_type(&mut self, field_type: &FieldType, pool: &mut Pool) -> Option<u8> {
        let entry = EventTypeV1::new(match field_type {
            FieldType::Scalar(base) => EventType::Scalar(*base),
            FieldType::Array(element, len) => EventType::Array { element: self.add_type(element, pool)?, len: *len },
            FieldType::Option(element) => EventType::Option(self.add_type(element, pool)?),
            FieldType::Vec(element) => EventType::Vec(self.add_type(element, pool)?),
            FieldType::Struct(fields) => EventType::Struct(self.add_fields(fields, pool)?),
        });

        let index = self.types.iter().position(|known| *known == entry).unwrap_or_else(|| {
            self.types.push(entry);
            self.types.len().saturating_sub(1)
        });

        u8::try_from(index).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn layout(fields: serde_json::Value) -> EventLayout {
        let mut sink = Sink::default();
        let fields = read_fields(&Node::root(&fields), &mut sink).unwrap();

        EventLayout {
            name: "Paid".to_owned(),
            program: ValueRefV1::default(),
            discriminator: discriminator("Paid"),
            fields,
        }
    }

    #[test]
    fn the_discriminator_is_anchors() {
        assert_eq!(discriminator("DepositResultEvent"), [0x7b, 0x40, 0xdc, 0x04, 0x58, 0x67, 0x7f, 0xcc]);
    }

    #[test]
    fn a_path_names_a_scalar_through_structs() {
        let event = layout(json!([
            ["user", "address"],
            ["amounts", { "struct": [["shares", "u64"], ["assets", "u64"]] }],
            ["legs", { "vec": "u64" }]
        ]));

        assert_eq!(event.path_type("amounts.shares"), Ok(BaseType::U64));
        assert_eq!(event.path_type("user"), Ok(BaseType::Address));
        assert!(event.path_type("amounts").is_err());
        assert!(event.path_type("legs").is_err());
        assert!(event.path_type("amounts.fee").is_err());
    }

    #[test]
    fn a_type_names_only_types_before_it() {
        let event = layout(json!([
            ["a", "u64"],
            ["inner", { "struct": [["b", "u64"], ["c", { "option": "address" }]] }],
            ["d", { "array": ["u8", 32] }]
        ]));
        let mut tables = EventTables::default();
        tables.add(&event, &mut Pool::default()).unwrap();

        assert_eq!(tables.types.len(), 6);
        assert_eq!(tables.fields.len(), 5);
        tables.types.iter().zip(0u8..).for_each(|(entry, index)| match entry.decode().unwrap() {
            EventType::Option(element) | EventType::Vec(element) | EventType::Array { element, .. } => {
                assert!(element < index)
            }
            EventType::Struct(range) => {
                let members = &tables.fields[usize::from(range.first)..usize::from(range.first + range.count)];
                assert!(members.iter().all(|member| member.field_type < index));
            }
            EventType::Scalar(_) => {}
        });
    }
}
