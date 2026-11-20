//! A read's outputs as JSON, as an endpoint answers them and as the service returns them. An
//! integer is a decimal string in base units, an address is base58, and bytes are hex.

use serde_json::{Map, Value};

use sdp_intents_render::{Reader, Value as Read};
use sdp_intents_spec::{BaseType, Interface, ValueType};

use crate::json::{base58, from_base58, hex};
use crate::read::ReadAmount;
use crate::PlanError;

const LENGTH_PREFIX: usize = 4;

/// Each output of the interface, by name, in borsh and in order.
pub(crate) fn encode_outputs(interface: &Interface<'_>, outputs: &Map<String, Value>) -> Result<Vec<u8>, PlanError> {
    let encoded = interface.outputs()?.iter().zip(0u8..).map(|(output, index)| {
        let name = core::str::from_utf8(interface.text(output.name)?).map_err(|_| PlanError::ReadOutput(index))?;
        let value = outputs.get(name).ok_or(PlanError::ReadOutput(index))?;

        encode(value, output.value_type()?).ok_or(PlanError::ReadOutput(index))
    });

    Ok(encoded.collect::<Result<Vec<_>, _>>()?.concat())
}

/// Each output of the interface, by name, as JSON.
pub fn outputs_json(interface: &Interface<'_>, outputs: &[u8]) -> Result<Map<String, Value>, PlanError> {
    let mut reader = Reader(outputs);

    interface
        .outputs()?
        .iter()
        .map(|output| {
            let name = String::from_utf8_lossy(interface.text(output.name)?).into_owned();

            Ok((name, value_json(&reader.read(output.value_type()?, false)?)))
        })
        .collect()
}

/// `outputs_json`, with each amount as Solana RPC gives a token amount: the base units, the mint's
/// decimals, and the decimal text.
pub fn outputs_with_amounts_json(
    interface: &Interface<'_>,
    outputs: &[u8],
    amounts: &[ReadAmount],
) -> Result<Map<String, Value>, PlanError> {
    let mut json = outputs_json(interface, outputs)?;
    let output_names = interface.outputs()?;

    for amount in amounts {
        let output = output_names.get(usize::from(amount.output)).ok_or(PlanError::ReadOutput(amount.output))?;
        let name = String::from_utf8_lossy(interface.text(output.name)?).into_owned();

        if let Some(Value::String(base_units)) = json.get(&name).cloned() {
            let decimal = sdp_intents_render::with_decimals(base_units.clone(), Some(amount.decimals));
            let rpc_form = serde_json::json!({
                "amount": base_units,
                "decimals": amount.decimals,
                "uiAmountString": decimal,
                "mint": base58(&amount.mint),
            });
            json.insert(name, rpc_form);
        }
    }

    Ok(json)
}

fn value_json(value: &Read<'_>) -> Value {
    match value {
        Read::Absent => Value::Null,
        Read::Unsigned(integer) => Value::String(integer.to_string()),
        Read::Signed(integer) => Value::String(integer.to_string()),
        Read::Bool(flag) => Value::Bool(*flag),
        Read::Address(address) => Value::String(base58(address)),
        Read::Text(text) => Value::String((*text).to_owned()),
        Read::Bytes(bytes) => Value::String(hex(bytes)),
        Read::List(items) => Value::Array(items.iter().map(value_json).collect()),
    }
}

fn encode(value: &Value, value_type: ValueType) -> Option<Vec<u8>> {
    if !value_type.array {
        return encode_base(value, value_type.base);
    }

    let items = value.as_array()?;
    let encoded = items.iter().map(|item| encode_base(item, value_type.base)).collect::<Option<Vec<_>>>()?;

    Some([length_prefix(items.len())?.to_vec(), encoded.concat()].concat())
}

fn encode_base(value: &Value, base: BaseType) -> Option<Vec<u8>> {
    match base {
        BaseType::Bool => Some(vec![u8::from(value.as_bool()?)]),
        BaseType::Address | BaseType::Mint => from_base58(value.as_str()?).map(|address| address.0.to_vec()),
        BaseType::String => prefixed(value.as_str()?.as_bytes()),
        BaseType::Bytes => prefixed(&decode_hex(value.as_str()?)?),
        BaseType::Intent | BaseType::StatedIntent => None,
        integer @ (BaseType::U8
        | BaseType::U16
        | BaseType::U32
        | BaseType::U64
        | BaseType::U128
        | BaseType::I8
        | BaseType::I16
        | BaseType::I32
        | BaseType::I64
        | BaseType::I128) => encode_integer(value.as_str()?, integer),
    }
}

/// The integer in little endian, at its type's width. A value outside the type's range has no form.
fn encode_integer(text: &str, base: BaseType) -> Option<Vec<u8>> {
    Some(match base {
        BaseType::U8 => text.parse::<u8>().ok()?.to_le_bytes().to_vec(),
        BaseType::U16 => text.parse::<u16>().ok()?.to_le_bytes().to_vec(),
        BaseType::U32 => text.parse::<u32>().ok()?.to_le_bytes().to_vec(),
        BaseType::U64 => text.parse::<u64>().ok()?.to_le_bytes().to_vec(),
        BaseType::U128 => text.parse::<u128>().ok()?.to_le_bytes().to_vec(),
        BaseType::I8 => text.parse::<i8>().ok()?.to_le_bytes().to_vec(),
        BaseType::I16 => text.parse::<i16>().ok()?.to_le_bytes().to_vec(),
        BaseType::I32 => text.parse::<i32>().ok()?.to_le_bytes().to_vec(),
        BaseType::I64 => text.parse::<i64>().ok()?.to_le_bytes().to_vec(),
        BaseType::I128 => text.parse::<i128>().ok()?.to_le_bytes().to_vec(),
        BaseType::Bool
        | BaseType::Address
        | BaseType::Mint
        | BaseType::String
        | BaseType::Bytes
        | BaseType::Intent
        | BaseType::StatedIntent => return None,
    })
}

fn prefixed(bytes: &[u8]) -> Option<Vec<u8>> {
    Some([length_prefix(bytes.len())?.to_vec(), bytes.to_vec()].concat())
}

fn length_prefix(len: usize) -> Option<[u8; LENGTH_PREFIX]> {
    u32::try_from(len).ok().map(u32::to_le_bytes)
}

fn decode_hex(text: &str) -> Option<Vec<u8>> {
    let digits = text.as_bytes();

    if !digits.len().is_multiple_of(2) {
        return None;
    }

    digits
        .chunks(2)
        .map(|pair| core::str::from_utf8(pair).ok().and_then(|pair| u8::from_str_radix(pair, 16).ok()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn of(base: BaseType, array: bool) -> ValueType {
        ValueType { base, array }
    }

    #[test]
    fn encodes_each_type_in_borsh() {
        let address = base58(&sdp_intents_spec::Address([7; 32]));

        assert_eq!(encode(&Value::from("258"), of(BaseType::U16, false)), Some(vec![2, 1]));
        assert_eq!(encode(&Value::from("-2"), of(BaseType::I16, false)), Some(vec![0xfe, 0xff]));
        assert_eq!(encode(&Value::Bool(true), of(BaseType::Bool, false)), Some(vec![1]));
        assert_eq!(encode(&Value::from(address.as_str()), of(BaseType::Address, false)), Some(vec![7; 32]));
        assert_eq!(encode(&serde_json::json!(["1", "2"]), of(BaseType::U8, true)), Some(vec![2, 0, 0, 0, 1, 2]));
        assert_eq!(encode(&Value::from("0a0b"), of(BaseType::Bytes, false)), Some(vec![2, 0, 0, 0, 10, 11]));
    }

    #[test]
    fn refuses_a_value_outside_its_type() {
        assert_eq!(encode(&Value::from("256"), of(BaseType::U8, false)), None);
        assert_eq!(encode(&Value::from("-129"), of(BaseType::I8, false)), None);
        assert_eq!(encode(&Value::from(5), of(BaseType::U64, false)), None);
        assert_eq!(encode(&Value::from("abc"), of(BaseType::Address, false)), None);
    }
}
