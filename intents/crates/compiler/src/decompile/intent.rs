use sdp_intents_spec::{Address, BaseType, Implementation, Intent, IntentOptions, Interface, SpecError, ValueType};
use serde_json::{Map, Value};

use super::json::{base58, hex, utf8};
use super::{document_name, DecompileError, Organizations};
use crate::id::format_version;

/// The documents that an intent names, as the registry holds them.
#[derive(Clone, Copy)]
pub struct IntentDocumentBytes<'d> {
    pub interface: &'d [u8],
    pub implementation: &'d [u8],
}

/// An intent as a plan request writes a nested intent: `interface` and `implementation` at their
/// exact versions, `inputs` in base units, and `options` that differ from the defaults.
pub fn decompile_intent(
    bytes: &[u8],
    documents: IntentDocumentBytes<'_>,
    organizations: &Organizations,
) -> Result<Value, DecompileError> {
    let intent = Intent::parse(bytes)?;
    let interface = Interface::parse(documents.interface)?;
    let implementation = Implementation::parse(documents.implementation)?;

    if interface.id() != intent.interface() || implementation.id() != intent.implementation() {
        return Err(DecompileError::WrongInterface);
    }

    let names =
        interface.inputs()?.iter().map(|input| interface.text(input.name).map_err(DecompileError::from).and_then(utf8));
    let values = interface
        .inputs()?
        .iter()
        .zip(0u8..)
        .map(|(input, index)| input_value(intent.input(index)?, input.value_type()?, input.optional()));
    let inputs = names
        .zip(values)
        .map(|(name, value)| Ok((name?.to_owned(), value?)))
        .collect::<Result<Map<_, _>, DecompileError>>()?;

    let exact = |id, name| -> Result<String, DecompileError> {
        Ok(format!("{}@{}", document_name(id, name, organizations)?, format_version(id.version)))
    };

    Ok(Value::Object(Map::from_iter([
        ("interface".to_owned(), Value::from(exact(interface.id(), interface.name()?)?)),
        ("implementation".to_owned(), Value::from(exact(implementation.id(), implementation.name()?)?)),
        ("inputs".to_owned(), Value::Object(inputs)),
        ("options".to_owned(), options(intent.options()?)),
    ])))
}

/// The flags that differ from the defaults, as `read_options` in `intent.rs` reads them.
fn options(options: IntentOptions) -> Value {
    let defaults = IntentOptions::default();
    let flags = [
        ("allowUnapproved", options.allow_unapproved, defaults.allow_unapproved),
        ("assertions", options.assertions, defaults.assertions),
        ("verifyIntent", options.verify_intent, defaults.verify_intent),
    ];

    Value::Object(
        flags
            .into_iter()
            .filter(|(_, set, default)| set != default)
            .map(|(name, set, _)| (name.to_owned(), Value::Bool(set)))
            .collect(),
    )
}

/// One input's borsh as the JSON that `borsh.rs` encodes, which must use every byte.
pub(super) fn input_value(bytes: &[u8], value_type: ValueType, optional: bool) -> Result<Value, DecompileError> {
    let mut reader = Reader(bytes);
    let value = match optional {
        true if reader.take(1)? == [0] => Value::Null,
        _ => reader.value(value_type)?,
    };

    match reader.0.is_empty() {
        true => Ok(value),
        false => Err(DecompileError::Spec(SpecError::LengthMismatch)),
    }
}

struct Reader<'b>(&'b [u8]);

impl Reader<'_> {
    fn value(&mut self, value_type: ValueType) -> Result<Value, DecompileError> {
        if !value_type.array {
            return self.base(value_type.base);
        }

        let count = self.length()?;

        (0..count).map(|_| self.base(value_type.base)).collect::<Result<Vec<_>, _>>().map(Value::Array)
    }

    fn base(&mut self, base: BaseType) -> Result<Value, DecompileError> {
        match base {
            BaseType::Bool => match self.take(1)? {
                [0] => Ok(Value::Bool(false)),
                [1] => Ok(Value::Bool(true)),
                _ => Err(DecompileError::Spec(SpecError::BadCode)),
            },
            BaseType::Address | BaseType::Mint => Ok(Value::from(base58(&Address(self.array()?)))),
            BaseType::String => {
                let len = self.length()?;

                Ok(Value::from(utf8(self.take(len)?)?))
            }
            BaseType::Bytes => {
                let len = self.length()?;

                Ok(Value::from(hex(self.take(len)?)))
            }
            BaseType::Intent | BaseType::StatedIntent => Err(DecompileError::Unrepresentable("a nested intent input")),
            BaseType::U8 | BaseType::U16 | BaseType::U32 | BaseType::U64 | BaseType::U128 => {
                Ok(Value::from(u128::from_le_bytes(self.widened(base, 0)?).to_string()))
            }
            BaseType::I8 | BaseType::I16 | BaseType::I32 | BaseType::I64 | BaseType::I128 => {
                Ok(Value::from(i128::from_le_bytes(self.widened(base, 0xff)?).to_string()))
            }
        }
    }

    /// An integer of `base`'s width in 16 bytes. A signed integer fills with `negative_fill` when its
    /// top bit is set.
    fn widened(&mut self, base: BaseType, negative_fill: u8) -> Result<[u8; 16], DecompileError> {
        let bytes = self.take(width(base))?;
        let negative = negative_fill != 0 && bytes.last().is_some_and(|top| top & 0x80 != 0);
        let mut wide = [if negative { negative_fill } else { 0 }; 16];
        wide.get_mut(..bytes.len()).ok_or(SpecError::OutOfBounds)?.copy_from_slice(bytes);

        Ok(wide)
    }

    fn array(&mut self) -> Result<[u8; 32], DecompileError> {
        self.take(32)?.try_into().map_err(|_| DecompileError::Spec(SpecError::Truncated))
    }

    fn length(&mut self) -> Result<usize, DecompileError> {
        let bytes: [u8; 4] = self.take(4)?.try_into().map_err(|_| SpecError::Truncated)?;

        usize::try_from(u32::from_le_bytes(bytes)).map_err(|_| DecompileError::Spec(SpecError::OutOfBounds))
    }

    fn take(&mut self, len: usize) -> Result<&[u8], DecompileError> {
        let (taken, rest) = self.0.split_at_checked(len).ok_or(SpecError::Truncated)?;
        self.0 = rest;

        Ok(taken)
    }
}

fn width(base: BaseType) -> usize {
    match base {
        BaseType::U8 | BaseType::I8 => 1,
        BaseType::U16 | BaseType::I16 => 2,
        BaseType::U32 | BaseType::I32 => 4,
        BaseType::U64 | BaseType::I64 => 8,
        _ => 16,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{full_catalog, SOLANA_ORG};

    const TRANSFER: &str = r#"{
        "spec": "sdp-intents@1.0",
        "kind": "intent",
        "interface": "solana.org/token.transfer@^1",
        "implementation": "solana.org/spl-token-transfer@^1",
        "inputs": {
            "from": "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T",
            "to": "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
            "mint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
            "amount": "100000000",
            "memo": "rent"
        },
        "options": { "assertions": false }
    }"#;

    fn decompiled(text: &str) -> Value {
        let catalog = full_catalog();
        let compiled = catalog.compile_intent(text).unwrap();
        let documents = IntentDocumentBytes {
            interface: &compiled.interface.bytes,
            implementation: &compiled.implementation.bytes,
        };
        let organizations = Organizations::from([(SOLANA_ORG, "solana.org".to_owned())]);

        decompile_intent(&compiled.bytes, documents, &organizations).unwrap()
    }

    #[test]
    fn names_exact_versions_and_compiles_to_the_same_bytes() {
        let value = decompiled(TRANSFER);

        assert_eq!(value["interface"], "solana.org/token.transfer@1.0.0");
        assert_eq!(value["implementation"], "solana.org/spl-token-transfer@1.0.0");
        assert_eq!(value["inputs"]["amount"], "100000000");
        assert_eq!(value["inputs"]["memo"], "rent");
        assert_eq!(value["options"], serde_json::json!({ "assertions": false }));

        let mut again = value;
        again["spec"] = Value::from("sdp-intents@1.0");
        again["kind"] = Value::from("intent");
        let catalog = full_catalog();

        assert_eq!(
            catalog.compile_intent(&again.to_string()).unwrap().bytes,
            catalog.compile_intent(TRANSFER).unwrap().bytes
        );
    }

    #[test]
    fn an_absent_optional_input_is_null() {
        let value = decompiled(&TRANSFER.replace(r#""memo": "rent""#, r#""memo": null"#));

        assert_eq!(value["inputs"]["memo"], Value::Null);
    }

    #[test]
    fn reads_signed_integers_and_lists() {
        let negative = (-2i16).to_le_bytes();
        let list = [3u8, 0, 0, 0, 1, 0, 1];

        assert_eq!(input_value(&negative, ValueType { base: BaseType::I16, array: false }, false).unwrap(), "-2");
        assert_eq!(
            input_value(&list, ValueType { base: BaseType::Bool, array: true }, false).unwrap(),
            serde_json::json!([true, false, true])
        );
    }

    #[test]
    fn refuses_bytes_after_the_value() {
        let error = input_value(&[1, 0], ValueType { base: BaseType::U8, array: false }, false).unwrap_err();

        assert_eq!(error, DecompileError::Spec(SpecError::LengthMismatch));
    }
}
