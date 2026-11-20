use sdp_intents_spec::wire::{InputV1, LandedOutputV1, OutputV1};
use sdp_intents_spec::{Interface, ValueRef, ValueSource};
use serde_json::Value;

use super::json::{flag, object, sparse_object, value_type};
use super::names::Names;
use super::post_condition::post_condition;
use super::{document_name, DecompileError, Organizations};
use crate::interface::Parts;

pub fn decompile_interface(bytes: &[u8], organizations: &Organizations) -> Result<Value, DecompileError> {
    let interface = Interface::parse(bytes)?;
    let names = Names::new(&interface, Vec::new(), interface.addresses()?)?;

    if !interface.literals()?.is_empty() {
        return Err(DecompileError::Unrepresentable("a literals table"));
    }

    let inputs: Vec<Value> = interface
        .inputs()?
        .iter()
        .zip(&names.inputs)
        .zip(0u8..)
        .map(|((input, name), index)| input_entry(input, name, interface.input_kind(index)?, &names))
        .collect::<Result<_, _>>()?;
    let suggestions = interface
        .suggestions()?
        .filter(|suggestions| suggestions.owner != sdp_intents_spec::Address::default())
        .map(|suggestions| {
            let owner =
                organizations.get(&suggestions.owner).ok_or(DecompileError::UnknownPublisher(suggestions.owner))?;

            Ok::<_, DecompileError>(Value::from(format!("{owner}/{}", super::utf8(interface.text(suggestions.name)?)?)))
        })
        .transpose()?;

    let outputs: Vec<Value> = interface
        .outputs()?
        .iter()
        .zip(&names.outputs)
        .zip(0u8..)
        .map(|((output, name), index)| output_entry(output, name, interface.output_amount_mint(index)?, &names))
        .collect::<Result<_, _>>()?;
    let landed: Vec<Value> = interface
        .landed_outputs()?
        .iter()
        .zip(&names.landed)
        .map(|(output, name)| landed_entry(output, name, &names))
        .collect::<Result<_, _>>()?;
    let displays_outputs = (0u8..)
        .take(outputs.len())
        .map(|index| interface.output_amount_mint(index).map(|mint| mint.source != ValueSource::None))
        .collect::<Result<Vec<_>, _>>()?
        .contains(&true);

    let post_conditions: Vec<Value> = interface
        .post_conditions()?
        .iter()
        .map(|condition| post_condition(condition, interface.post_condition_message(condition)?, &names))
        .collect::<Result<_, _>>()?;

    let spec =
        Parts { displays_outputs, lands: !landed.is_empty(), suggests: interface.suggestions()?.is_some() }.spec();

    Ok(sparse_object([
        ("spec", Some(Value::from(spec))),
        ("kind", Some(Value::from("interface"))),
        ("id", Some(Value::from(document_name(interface.id(), interface.name()?, organizations)?))),
        ("version", Some(Value::from(interface.id().version.to_string()))),
        ("read", interface.is_read().then_some(Value::Bool(true))),
        ("settlement", interface.settles_later().then(|| Value::from("async"))),
        ("suggestions", suggestions),
        ("inputs", Some(Value::Array(inputs))),
        ("outputs", Some(Value::Array(outputs))),
        ("landedOutputs", super::json::non_empty(landed)),
        ("display", Some(Value::from(names.template(interface.display()?)?))),
        ("postConditions", Some(Value::Array(post_conditions))),
    ]))
}

fn input_entry(input: &InputV1, name: &str, kind: Option<&str>, names: &Names<'_>) -> Result<Value, DecompileError> {
    let display = amount_display(input.amount_mint()?, names)?;

    Ok(sparse_object([
        ("name", Some(Value::from(name))),
        ("type", Some(value_type(input.value_type()?))),
        ("signer", flag(input.signer())),
        ("optional", flag(input.optional())),
        ("display", display),
        ("labelKind", kind.map(Value::from)),
    ]))
}

fn output_entry(output: &OutputV1, name: &str, mint: ValueRef, names: &Names<'_>) -> Result<Value, DecompileError> {
    Ok(sparse_object([
        ("name", Some(Value::from(name))),
        ("type", Some(value_type(output.value_type()?))),
        ("display", amount_display(mint, names)?),
    ]))
}

fn landed_entry(output: &LandedOutputV1, name: &str, names: &Names<'_>) -> Result<Value, DecompileError> {
    Ok(sparse_object([
        ("name", Some(Value::from(name))),
        ("type", Some(value_type(output.value_type()?))),
        ("display", amount_display(output.amount_mint()?, names)?),
    ]))
}

/// `{ "amount": { "mint": "{inputs.mint}" } }`, or `None` with no display.
fn amount_display(mint: ValueRef, names: &Names<'_>) -> Result<Option<Value>, DecompileError> {
    Ok(match mint.source {
        ValueSource::None => None,
        ValueSource::Input
        | ValueSource::Output
        | ValueSource::Payer
        | ValueSource::Account
        | ValueSource::Address
        | ValueSource::Literal
        | ValueSource::Bumps
        | ValueSource::StepOutput
        | ValueSource::StepFact
        | ValueSource::IntentInterface
        | ValueSource::IntentImplementation
        | ValueSource::StatedBuild => {
            Some(object([("amount", object([("mint", Value::from(names.reference(mint)?))]))]))
        }
    })
}
