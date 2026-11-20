//! Post conditions, which interfaces and implementations write the same way.

use sdp_intents_spec::wire::{PostConditionV1, ValueRefV1};
use sdp_intents_spec::{CheckKind, SpecError, ValueRef};
use serde_json::{Map, Value};

use super::json::object;
use super::names::Names;
use super::DecompileError;
use crate::encoding::base58;
use crate::post_condition::{Check, Slot, CHECKS};

/// `message` is the compiled template that `condition.message` names.
pub(super) fn post_condition(
    condition: &PostConditionV1,
    message: sdp_intents_spec::Template<'_>,
    names: &Names<'_>,
) -> Result<Value, DecompileError> {
    let kind = CheckKind::try_from(condition.check)?;
    let form = CHECKS.iter().find(|form| form.kind == kind).ok_or(SpecError::BadCode)?;

    let body = match kind {
        CheckKind::InvokesOnly => programs(condition, names)?,
        CheckKind::Outflow
        | CheckKind::Inflow
        | CheckKind::NoOtherOutflows
        | CheckKind::NoAuthorityChange
        | CheckKind::Delegates
        | CheckKind::NoDelegate
        | CheckKind::NoOutflow => arguments(condition, form, names)?,
    };

    Ok(object([(form.key, body), ("message", Value::from(names.template(message)?))]))
}

fn arguments(condition: &PostConditionV1, form: &Check, names: &Names<'_>) -> Result<Value, DecompileError> {
    let argument = |slot: Slot| -> Result<ValueRefV1, DecompileError> {
        match slot {
            Slot::Arg(index) => condition.args.get(index).copied().ok_or(DecompileError::Spec(SpecError::BadIndex)),
            Slot::Delegate => Ok(condition.delegate()),
        }
    };

    let entries: Map<String, Value> = form
        .args
        .iter()
        .map(|arg| {
            let value = names.reference(ValueRef::try_from(argument(arg.slot)?)?)?;

            Ok((arg.key.to_owned(), Value::from(value)))
        })
        .collect::<Result<_, DecompileError>>()?;

    Ok(Value::Object(entries))
}

fn programs(condition: &PostConditionV1, names: &Names<'_>) -> Result<Value, DecompileError> {
    let first = usize::from(condition.programs.first);
    let end = first.saturating_add(usize::from(condition.programs.count));
    let programs = names.addresses.get(first..end).ok_or(SpecError::OutOfBounds)?;

    Ok(Value::Array(programs.iter().map(|program| Value::from(base58(program))).collect()))
}
