//! An implementation's event layouts and landed bindings, as `implementation/landed.rs` reads them.

use sdp_intents_spec::wire::{EventFieldV1, EventV1, RangeV1};
use sdp_intents_spec::{EventLayout, EventType, LandedSource, ValueRef, ValueSource, PATH_SEPARATOR};
use serde_json::{Map, Value};

use super::implementation::Document;
use super::json::{hex, object, sparse_object, utf8};
use super::DecompileError;
use crate::event_layout::discriminator;

impl Document<'_, '_> {
    /// `{ "<Name>": { "program": …, "fields": [ … ] } }`, or `None` with no events.
    pub(super) fn events(&self) -> Result<Option<Value>, DecompileError> {
        let events: Map<String, Value> =
            self.view.events()?.iter().map(|event| self.event(event)).collect::<Result<_, _>>()?;

        Ok((!events.is_empty()).then_some(Value::Object(events)))
    }

    fn event(&self, event: &EventV1) -> Result<(String, Value), DecompileError> {
        let name = utf8(self.view.text(event.name)?)?.to_owned();
        let program = ValueRef::try_from(event.program)?;
        let program = match program.source {
            ValueSource::Address => self.names.address(program.index)?,
            ValueSource::None
            | ValueSource::Input
            | ValueSource::Output
            | ValueSource::Payer
            | ValueSource::Account
            | ValueSource::Literal
            | ValueSource::Bumps
            | ValueSource::StepOutput
            | ValueSource::StepFact
            | ValueSource::IntentInterface
            | ValueSource::IntentImplementation
            | ValueSource::StatedBuild => self.names.reference(program)?,
        };
        let stated = (event.discriminator != discriminator(&name)).then(|| Value::from(hex(&event.discriminator)));
        let entry = sparse_object([
            ("program", Some(Value::from(program))),
            ("fields", Some(self.fields(&self.view.event_layout()?, event.fields)?)),
            ("discriminator", stated),
        ]);

        Ok((name, entry))
    }

    /// `[["name", <type>], …]`. [`EventLayout`] bounds the nodes that the walk writes.
    fn fields(&self, layout: &EventLayout<'_>, fields: RangeV1) -> Result<Value, DecompileError> {
        let fields: Vec<Value> = layout
            .fields(fields)?
            .iter()
            .map(|field: &EventFieldV1| {
                let name = utf8(layout.field_name(field)?)?;

                Ok(Value::Array(vec![Value::from(name), self.event_type(layout, field.field_type)?]))
            })
            .collect::<Result<_, DecompileError>>()?;

        Ok(Value::Array(fields))
    }

    fn event_type(&self, layout: &EventLayout<'_>, index: u8) -> Result<Value, DecompileError> {
        Ok(match layout.event_type(index)? {
            EventType::Scalar(base) => Value::from(crate::value_type::name(base)),
            EventType::Array { element, len } => {
                object([("array", Value::Array(vec![self.event_type(layout, element)?, Value::from(len)]))])
            }
            EventType::Option(element) => object([("option", self.event_type(layout, element)?)]),
            EventType::Vec(element) => object([("vec", self.event_type(layout, element)?)]),
            EventType::Struct(fields) => object([("struct", self.fields(layout, fields)?)]),
        })
    }

    /// `{ "<landed output>": <binding> }`, or `None` with no bindings.
    pub(super) fn landed(&self) -> Result<Option<Value>, DecompileError> {
        let bindings: Map<String, Value> = self
            .view
            .landed()?
            .iter()
            .map(|binding| {
                let name = self
                    .names
                    .landed
                    .get(usize::from(binding.output))
                    .ok_or(DecompileError::Spec(sdp_intents_spec::SpecError::BadIndex))?;

                Ok((name.clone(), self.binding(binding.source()?)?))
            })
            .collect::<Result<_, DecompileError>>()?;

        Ok((!bindings.is_empty()).then_some(Value::Object(bindings)))
    }

    fn binding(&self, source: LandedSource) -> Result<Value, DecompileError> {
        let delta = |owner: ValueRef, mint: ValueRef, direction: Option<&str>| -> Result<Value, DecompileError> {
            Ok(object([(
                "delta",
                sparse_object([
                    ("owner", Some(Value::from(self.names.value(owner)?))),
                    ("mint", Some(Value::from(self.names.value(mint)?))),
                    ("direction", direction.map(Value::from)),
                ]),
            )]))
        };

        match source {
            LandedSource::Field { event, path } => self.event_binding(event, Some(path), None),
            LandedSource::Sum { event, path } => self.event_binding(event, Some(path), Some("sum")),
            LandedSource::Count { event } => self.event_binding(event, None, Some("count")),
            LandedSource::Increase { owner, mint } => delta(owner, mint, None),
            LandedSource::Decrease { owner, mint } => delta(owner, mint, Some("decrease")),
        }
    }

    /// `{ "event": …, "field": … }`, with `"sum": true` or `"count": true`. Paths that add up are a
    /// list.
    fn event_binding(
        &self,
        event: u8,
        path: Option<sdp_intents_spec::wire::PoolRefV1>,
        flag: Option<&str>,
    ) -> Result<Value, DecompileError> {
        let field = path
            .map(|path| {
                let text = utf8(self.view.text(path)?)?;
                let paths: Vec<&str> = text.split(char::from(PATH_SEPARATOR)).collect();

                Ok::<_, DecompileError>(match paths.as_slice() {
                    [one] => Value::from(*one),
                    _ => Value::from(paths),
                })
            })
            .transpose()?;

        Ok(sparse_object([
            ("event", Some(Value::from(self.event_name(event)?))),
            ("field", field),
            ("sum", (flag == Some("sum")).then_some(Value::Bool(true))),
            ("count", (flag == Some("count")).then_some(Value::Bool(true))),
        ]))
    }

    pub(super) fn event_name(&self, event: u8) -> Result<&str, DecompileError> {
        let event = self
            .view
            .events()?
            .get(usize::from(event))
            .ok_or(DecompileError::Spec(sdp_intents_spec::SpecError::BadIndex))?;

        utf8(self.view.text(event.name)?)
    }
}
