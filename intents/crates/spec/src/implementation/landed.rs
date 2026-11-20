//! What an implementation reports after its transaction lands (`DESIGN.md`, 4.1 and 4.19): the
//! layouts of the events that its programs emit, a binding for each landed output of the interface,
//! and a flow's named outcomes. Spec 1.3 adds them. Their fixed part follows the names' fixed part
//! in the extension area, and their tables lie in the body, as every table does.
//!
//! An event layout is a borsh layout. Its types form a table in which an array, an option, a vec, or
//! a struct names only types before it, so a walk over a layout always ends. Two fields can share a
//! type, so a walk can still visit a type many times. Each type and each event therefore expands to
//! at most [`MAX_EVENT_LAYOUT_NODES`] nodes, and a reader walks the types only through
//! [`EventLayout`], which checks that bound. A path such as `amounts.shares` names a scalar field
//! through nested structs, by name.

use bytemuck::{Pod, Zeroable};

use super::view::Implementation;
use super::wire::RecipeKind;
use crate::code::wire_code;
use crate::counts::check_index;
use crate::region::Region;
use crate::{
    BaseType, PodU16, PoolRefV1, RangeV1, SpecError, TableRefV1, ValueRef, ValueRefV1, ValueSource, LANDED_MINOR,
};

/// Joins the paths of a field binding whose values add up, such as `available+disinvested`.
pub const PATH_SEPARATOR: u8 = b'+';

/// The most nodes that one type or one event expands to, when each field and each element counts
/// as a node of its own. A walk over an event visits each node once for each byte at most.
pub const MAX_EVENT_LAYOUT_NODES: u16 = 256;

/// An implementation's event types and fields, after the check that no type or event expands past
/// [`MAX_EVENT_LAYOUT_NODES`]. Only [`Implementation::event_layout`] builds one.
#[derive(Clone, Copy)]
pub struct EventLayout<'a> {
    implementation: Implementation<'a>,
    types: &'a [EventTypeV1],
    fields: &'a [EventFieldV1],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct LandedDocV1 {
    pub events: TableRefV1,
    pub event_fields: TableRefV1,
    pub event_types: TableRefV1,
    pub landed: TableRefV1,
    pub event_filters: TableRefV1,
    pub outcomes: TableRefV1,
    pub outcome_outputs: TableRefV1,
}

/// An Anchor event: `discriminator` then the fields in borsh. `program` is an address or an input,
/// and only an event that this program printed or emitted counts.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct EventV1 {
    pub name: PoolRefV1,
    pub program: ValueRefV1,
    pub discriminator: [u8; 8],
    /// A range of the event fields table.
    pub fields: RangeV1,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct EventFieldV1 {
    pub name: PoolRefV1,
    /// An index of the event types table.
    pub field_type: u8,
}

/// `payload` holds the type's data, laid out as `EventType` reads it.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct EventTypeV1 {
    pub kind: u8,
    pub payload: [u8; 3],
}

/// A landed output of the interface, by index, and where its value comes from. `payload` holds the
/// source's data, laid out as `LandedSource` reads it.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct LandedV1 {
    pub output: u8,
    pub kind: u8,
    pub payload: [u8; 6],
}

/// An event condition matches an event whose field at `path` holds `value`.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct EventFilterV1 {
    pub path: PoolRefV1,
    pub value: ValueRefV1,
}

/// A terminal outcome of a flow, such as `fulfilled`: the condition that ends the flow with it, and
/// the landed outputs that its event gives.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct OutcomeV1 {
    pub name: PoolRefV1,
    pub condition: u8,
    /// A range of the outcome outputs table.
    pub outputs: RangeV1,
}

/// A landed output of the interface, by index, and the field of the outcome's event that holds it.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct OutcomeOutputV1 {
    pub output: u8,
    pub path: PoolRefV1,
}

wire_code! {
    pub enum EventTypeKind {
        /// `payload[0]` is a `BaseType`: an integer, a bool, an address, a string, or bytes.
        Scalar = 1,
        /// `payload[0]` is the element type, and `payload[1..3]` the length.
        Array = 2,
        Option = 3,
        Vec = 4,
        /// `payload[0..2]` is a range of the event fields table.
        Struct = 5,
    }
}

/// A decoded `EventTypeV1`. Each type index names a type before the one that holds it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EventType {
    Scalar(BaseType),
    Array { element: u8, len: u16 },
    Option(u8),
    Vec(u8),
    Struct(RangeV1),
}

wire_code! {
    pub enum LandedKind {
        /// The field at a path of the one event that matches.
        Field = 1,
        /// The sum of the field over every event that matches.
        Sum = 2,
        /// How many events match.
        Count = 3,
        /// How much a token balance grew, from the transaction's balances before and after.
        Increase = 4,
        /// How much a token balance shrank.
        Decrease = 5,
    }
}

/// A decoded `LandedV1` payload.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LandedSource {
    Field { event: u8, path: PoolRefV1 },
    Sum { event: u8, path: PoolRefV1 },
    Count { event: u8 },
    Increase { owner: ValueRef, mint: ValueRef },
    Decrease { owner: ValueRef, mint: ValueRef },
}

/// The event and the filters of an event condition, from its payload.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EventCondition {
    pub event: u8,
    pub filters: RangeV1,
}

impl EventTypeV1 {
    pub fn new(event_type: EventType) -> Self {
        let (kind, payload) = match event_type {
            EventType::Scalar(base) => (EventTypeKind::Scalar, [base.into(), 0, 0]),
            EventType::Array { element, len } => {
                let [low, high] = len.to_le_bytes();

                (EventTypeKind::Array, [element, low, high])
            }
            EventType::Option(element) => (EventTypeKind::Option, [element, 0, 0]),
            EventType::Vec(element) => (EventTypeKind::Vec, [element, 0, 0]),
            EventType::Struct(fields) => (EventTypeKind::Struct, [fields.first, fields.count, 0]),
        };

        Self { kind: kind.into(), payload }
    }

    pub fn decode(&self) -> Result<EventType, SpecError> {
        let [first, second, third] = self.payload;

        Ok(match EventTypeKind::try_from(self.kind)? {
            EventTypeKind::Scalar => EventType::Scalar(scalar(BaseType::try_from(first)?)?),
            EventTypeKind::Array => EventType::Array { element: first, len: u16::from_le_bytes([second, third]) },
            EventTypeKind::Option => EventType::Option(first),
            EventTypeKind::Vec => EventType::Vec(first),
            EventTypeKind::Struct => EventType::Struct(RangeV1 { first, count: second }),
        })
    }
}

/// An event field holds an integer, a bool, an address, a string, or bytes. A mint is an address.
fn scalar(base: BaseType) -> Result<BaseType, SpecError> {
    match base {
        BaseType::Mint | BaseType::Intent | BaseType::StatedIntent => Err(SpecError::BadCode),
        base @ BaseType::U8
        | base @ BaseType::U16
        | base @ BaseType::U32
        | base @ BaseType::U64
        | base @ BaseType::U128
        | base @ BaseType::I8
        | base @ BaseType::I16
        | base @ BaseType::I32
        | base @ BaseType::I64
        | base @ BaseType::I128
        | base @ BaseType::Bool
        | base @ BaseType::Address
        | base @ BaseType::String
        | base @ BaseType::Bytes => Ok(base),
    }
}

impl LandedV1 {
    pub fn new(output: u8, source: LandedSource) -> Self {
        let event_payload = |event: u8, path: PoolRefV1| {
            let (PodU16([offset_low, offset_high]), PodU16([len_low, len_high])) = (path.offset, path.len);

            [event, offset_low, offset_high, len_low, len_high, 0]
        };
        let balance_payload = |owner: ValueRef, mint: ValueRef| {
            let ([owner_source, owner_index], [mint_source, mint_index]) = (owner.to_bytes(), mint.to_bytes());

            [owner_source, owner_index, mint_source, mint_index, 0, 0]
        };
        let (kind, payload) = match source {
            LandedSource::Field { event, path } => (LandedKind::Field, event_payload(event, path)),
            LandedSource::Sum { event, path } => (LandedKind::Sum, event_payload(event, path)),
            LandedSource::Count { event } => (LandedKind::Count, [event, 0, 0, 0, 0, 0]),
            LandedSource::Increase { owner, mint } => (LandedKind::Increase, balance_payload(owner, mint)),
            LandedSource::Decrease { owner, mint } => (LandedKind::Decrease, balance_payload(owner, mint)),
        };

        Self { output, kind: kind.into(), payload }
    }

    pub fn source(&self) -> Result<LandedSource, SpecError> {
        let [first, second, third, fourth, fifth, sixth] = self.payload;
        let path = PoolRefV1 { offset: PodU16([second, third]), len: PodU16([fourth, fifth]) };
        let owner = ValueRef::from_bytes([first, second]);
        let mint = ValueRef::from_bytes([third, fourth]);
        let unused = |bytes: &[u8]| match bytes.iter().all(|byte| *byte == 0) {
            true => Ok(()),
            false => Err(SpecError::BadCode),
        };

        match LandedKind::try_from(self.kind)? {
            LandedKind::Field => unused(&[sixth]).map(|()| LandedSource::Field { event: first, path }),
            LandedKind::Sum => unused(&[sixth]).map(|()| LandedSource::Sum { event: first, path }),
            LandedKind::Count => {
                unused(&[second, third, fourth, fifth, sixth]).map(|()| LandedSource::Count { event: first })
            }
            LandedKind::Increase => {
                unused(&[fifth, sixth])?;
                Ok(LandedSource::Increase { owner: owner?, mint: mint? })
            }
            LandedKind::Decrease => {
                unused(&[fifth, sixth])?;
                Ok(LandedSource::Decrease { owner: owner?, mint: mint? })
            }
        }
    }
}

impl EventCondition {
    /// The arguments of a `ConditionV1` of kind `Event`, which hold this payload in their six bytes.
    pub fn to_args(self) -> [ValueRefV1; 3] {
        [
            ValueRefV1 { source: self.event, index: self.filters.first },
            ValueRefV1 { source: self.filters.count, index: 0 },
            ValueRefV1::default(),
        ]
    }

    pub fn from_args(args: [ValueRefV1; 3]) -> Result<Self, SpecError> {
        let [first, second, third] = args;

        if second.index != 0 || third != ValueRefV1::default() {
            return Err(SpecError::BadCode);
        }

        Ok(Self { event: first.source, filters: RangeV1 { first: first.index, count: second.source } })
    }
}

impl<'a> EventLayout<'a> {
    /// Each type names only types before it. With that order, one pass finds how many nodes each
    /// type expands to.
    fn check_budget(&self, events: &[EventV1]) -> Result<(), SpecError> {
        let mut sizes = [0u16; 256];

        for (index, entry) in self.types.iter().enumerate() {
            let earlier = |element: u8| match usize::from(element) < index {
                true => sizes.get(usize::from(element)).copied().ok_or(SpecError::BadIndex),
                false => Err(SpecError::BadIndex),
            };
            let inner = match entry.decode()? {
                EventType::Scalar(_) => 0,
                EventType::Array { element, .. } | EventType::Option(element) | EventType::Vec(element) => {
                    earlier(element)?
                }
                EventType::Struct(range) => self.fields(range)?.iter().try_fold(0u16, |total, member| {
                    Ok::<_, SpecError>(total.saturating_add(earlier(member.field_type)?))
                })?,
            };

            *sizes.get_mut(index).ok_or(SpecError::BadIndex)? = within_budget(inner.saturating_add(1))?;
        }

        events.iter().try_for_each(|event| {
            let total = self.fields(event.fields)?.iter().try_fold(0u16, |total, field| {
                let size = sizes.get(usize::from(field.field_type)).ok_or(SpecError::BadIndex)?;

                Ok::<_, SpecError>(total.saturating_add(*size))
            })?;

            within_budget(total).map(|_| ())
        })
    }

    pub fn event_type(&self, index: u8) -> Result<EventType, SpecError> {
        self.types.get(usize::from(index)).ok_or(SpecError::BadIndex)?.decode()
    }

    pub fn fields(&self, fields: RangeV1) -> Result<&'a [EventFieldV1], SpecError> {
        self.fields.get(fields.within(self.fields.len())?).ok_or(SpecError::OutOfBounds)
    }

    pub fn field_name(&self, field: &EventFieldV1) -> Result<&'a [u8], SpecError> {
        self.implementation.text(field.name)
    }

    /// The field that `name` names among `fields`, and its position among them.
    pub fn field(&self, fields: RangeV1, name: &[u8]) -> Result<(usize, &'a EventFieldV1), SpecError> {
        let fields = self.fields(fields)?;
        let mut named = fields.iter().enumerate().filter(|(_, field)| self.field_name(field).ok() == Some(name));

        named.next().ok_or(SpecError::BadIndex)
    }

    /// The scalar type of the field that `path` names, such as `amounts.shares`, from `fields`. A
    /// path steps only into structs.
    pub fn path_type(&self, fields: RangeV1, path: &[u8]) -> Result<BaseType, SpecError> {
        let mut fields = fields;
        let mut segments = path.split(|byte| *byte == b'.').peekable();

        while let Some(segment) = segments.next() {
            let (_, field) = self.field(fields, segment)?;

            match (self.event_type(field.field_type)?, segments.peek()) {
                (EventType::Scalar(base), None) => return Ok(base),
                (EventType::Struct(inner), Some(_)) => fields = inner,
                (
                    EventType::Scalar(_)
                    | EventType::Struct(_)
                    | EventType::Array { .. }
                    | EventType::Option(_)
                    | EventType::Vec(_),
                    _,
                ) => return Err(SpecError::BadIndex),
            }
        }

        Err(SpecError::BadIndex)
    }
}

fn within_budget(size: u16) -> Result<u16, SpecError> {
    match size <= MAX_EVENT_LAYOUT_NODES {
        true => Ok(size),
        false => Err(SpecError::TooLarge),
    }
}

impl<'a> Implementation<'a> {
    /// The landed tables, or none before spec 1.3.
    pub fn landed_doc(&self) -> Result<Option<&'a LandedDocV1>, SpecError> {
        if self.spec_minor() < LANDED_MINOR {
            return Ok(None);
        }

        let offset = self.recipe_extension_len()?.saturating_add(core::mem::size_of::<super::names::NamesDocV1>());

        Region::new(self.extension()).fixed(offset).map(Some)
    }

    pub fn events(&self) -> Result<&'a [EventV1], SpecError> {
        self.landed_table(|doc| doc.events)
    }

    /// The event types and fields, checked against [`MAX_EVENT_LAYOUT_NODES`].
    pub fn event_layout(&self) -> Result<EventLayout<'a>, SpecError> {
        let layout = EventLayout {
            implementation: *self,
            types: self.landed_table(|doc| doc.event_types)?,
            fields: self.landed_table(|doc| doc.event_fields)?,
        };
        layout.check_budget(self.events()?)?;

        Ok(layout)
    }

    /// One binding for each landed output that the implementation reports.
    pub fn landed(&self) -> Result<&'a [LandedV1], SpecError> {
        self.landed_table(|doc| doc.landed)
    }

    pub fn event_filters(&self, filters: RangeV1) -> Result<&'a [EventFilterV1], SpecError> {
        let table: &'a [EventFilterV1] = self.landed_table(|doc| doc.event_filters)?;

        table.get(filters.within(table.len())?).ok_or(SpecError::OutOfBounds)
    }

    pub fn outcomes(&self) -> Result<&'a [OutcomeV1], SpecError> {
        self.landed_table(|doc| doc.outcomes)
    }

    pub fn outcome_outputs(&self, outcome: &OutcomeV1) -> Result<&'a [OutcomeOutputV1], SpecError> {
        let table: &'a [OutcomeOutputV1] = self.landed_table(|doc| doc.outcome_outputs)?;

        table.get(outcome.outputs.within(table.len())?).ok_or(SpecError::OutOfBounds)
    }

    /// The scalar type of the field that `path` names, such as `amounts.shares`, from `fields`.
    pub fn event_path_type(&self, fields: RangeV1, path: &[u8]) -> Result<BaseType, SpecError> {
        self.event_layout()?.path_type(fields, path)
    }

    fn landed_table<T: Pod>(&self, table: impl Fn(&LandedDocV1) -> TableRefV1) -> Result<&'a [T], SpecError> {
        match self.landed_doc()? {
            Some(doc) => self.table(table(doc)),
            None => Ok(&[]),
        }
    }

    /// Each type names only types before it, so no layout loops, and each expands within the node
    /// budget. Each binding names an event and a path that exist, and each landed output has one
    /// binding at most. Only a flow has outcomes.
    pub(super) fn validate_landed(&self) -> Result<(), SpecError> {
        let Some(doc) = self.landed_doc()? else { return Ok(()) };
        let fields: &[EventFieldV1] = self.table(doc.event_fields)?;

        let layout = self.event_layout()?;
        fields.iter().try_for_each(|field| self.text(field.name).map(|_| ()))?;
        self.events()?.iter().try_for_each(|event| self.check_event(&layout, event))?;

        let landed = self.landed()?;
        landed.iter().try_for_each(|binding| self.check_landed(binding))?;

        let repeated = landed
            .iter()
            .enumerate()
            .any(|(position, binding)| landed.iter().take(position).any(|earlier| earlier.output == binding.output));

        if repeated || (self.recipe()? != RecipeKind::Flow && !self.outcomes()?.is_empty()) {
            return Err(SpecError::BadRecipe);
        }

        self.outcomes()?.iter().try_for_each(|outcome| self.check_outcome(outcome))
    }

    fn check_event(&self, layout: &EventLayout<'a>, event: &EventV1) -> Result<(), SpecError> {
        self.text(event.name)?;
        layout.fields(event.fields)?.iter().try_for_each(|field| check_index(field.field_type, layout.types.len()))?;

        let program = ValueRef::try_from(event.program)?;

        match program.source {
            ValueSource::Address => check_index(program.index, self.addresses()?.len()),
            ValueSource::Input => Ok(()),
            ValueSource::None
            | ValueSource::Output
            | ValueSource::Payer
            | ValueSource::Account
            | ValueSource::Literal
            | ValueSource::Bumps
            | ValueSource::StepOutput
            | ValueSource::StepFact
            | ValueSource::IntentInterface
            | ValueSource::IntentImplementation
            | ValueSource::StatedBuild => Err(SpecError::BadIndex),
        }
    }

    fn check_landed(&self, binding: &LandedV1) -> Result<(), SpecError> {
        let events = self.events()?;
        let event = |index: u8| events.get(usize::from(index)).ok_or(SpecError::BadIndex);

        match binding.source()? {
            LandedSource::Field { event: index, path } => self.check_paths(event(index)?, self.text(path)?, false),
            LandedSource::Sum { event: index, path } => self.check_paths(event(index)?, self.text(path)?, true),
            LandedSource::Count { event: index } => event(index).map(|_| ()),
            LandedSource::Increase { owner, mint } | LandedSource::Decrease { owner, mint } => {
                [owner, mint].into_iter().try_for_each(|value| self.check_balance_value(value))
            }
        }
    }

    /// Paths joined by `+` add up, so with more than one, or in a sum, each names an unsigned
    /// integer.
    fn check_paths(&self, event: &EventV1, paths: &[u8], adds: bool) -> Result<(), SpecError> {
        let adds = adds || paths.contains(&PATH_SEPARATOR);

        paths.split(|byte| *byte == PATH_SEPARATOR).try_for_each(|path| {
            let base = self.event_path_type(event.fields, path)?;

            match !adds || base.is_unsigned() {
                true => Ok(()),
                false => Err(SpecError::BadCode),
            }
        })
    }

    /// A balance names an input, an output, or an address of the implementation.
    fn check_balance_value(&self, value: ValueRef) -> Result<(), SpecError> {
        match value.source {
            ValueSource::Input | ValueSource::Output => Ok(()),
            ValueSource::Address => check_index(value.index, self.addresses()?.len()),
            ValueSource::None
            | ValueSource::Payer
            | ValueSource::Account
            | ValueSource::Literal
            | ValueSource::Bumps
            | ValueSource::StepOutput
            | ValueSource::StepFact
            | ValueSource::IntentInterface
            | ValueSource::IntentImplementation
            | ValueSource::StatedBuild => Err(SpecError::BadIndex),
        }
    }

    /// An outcome's outputs come from its condition's event, so a condition of another kind has
    /// none.
    fn check_outcome(&self, outcome: &OutcomeV1) -> Result<(), SpecError> {
        self.text(outcome.name)?;
        let condition = self.condition(outcome.condition)?.ok_or(SpecError::BadIndex)?;
        let outputs = self.outcome_outputs(outcome)?;
        let event = match crate::ConditionKind::try_from(condition.kind)? {
            crate::ConditionKind::Event => Some(EventCondition::from_args(condition.args)?.event),
            crate::ConditionKind::Exists
            | crate::ConditionKind::Absent
            | crate::ConditionKind::Balance
            | crate::ConditionKind::PrivateBalance
            | crate::ConditionKind::Spent => None,
        };

        match event {
            Some(index) => {
                let fields = self.events()?.get(usize::from(index)).ok_or(SpecError::BadIndex)?.fields;

                outputs.iter().try_for_each(|output| self.event_path_type(fields, self.text(output.path)?).map(|_| ()))
            }
            None if outputs.is_empty() => Ok(()),
            None => Err(SpecError::BadRecipe),
        }
    }

    /// An event condition names an event that exists and filters at least one address field of it.
    pub(super) fn check_event_condition(&self, condition: EventCondition) -> Result<(), SpecError> {
        let fields = self.events()?.get(usize::from(condition.event)).ok_or(SpecError::BadIndex)?.fields;
        let filters = self.event_filters(condition.filters)?;
        let mut addresses = 0usize;

        for filter in filters {
            if self.event_path_type(fields, self.text(filter.path)?)? == BaseType::Address {
                addresses = addresses.saturating_add(1);
            }
        }

        match addresses {
            0 => Err(SpecError::BadRecipe),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::mem::size_of;

    #[test]
    fn layouts_are_pinned() {
        assert_eq!(size_of::<LandedDocV1>(), 21);
        assert_eq!(size_of::<EventV1>(), 16);
        assert_eq!(size_of::<EventFieldV1>(), 5);
        assert_eq!(size_of::<EventTypeV1>(), 4);
        assert_eq!(size_of::<LandedV1>(), 8);
        assert_eq!(size_of::<EventFilterV1>(), 6);
        assert_eq!(size_of::<OutcomeV1>(), 7);
        assert_eq!(size_of::<OutcomeOutputV1>(), 5);
    }

    #[test]
    fn an_event_type_decodes_back() {
        let types = [
            EventType::Scalar(BaseType::U64),
            EventType::Array { element: 3, len: 300 },
            EventType::Option(1),
            EventType::Vec(2),
            EventType::Struct(RangeV1 { first: 4, count: 2 }),
        ];

        types.into_iter().for_each(|event_type| assert_eq!(EventTypeV1::new(event_type).decode(), Ok(event_type)));
        assert_eq!(EventTypeV1::new(EventType::Scalar(BaseType::Mint)).decode(), Err(SpecError::BadCode));
    }

    #[test]
    fn a_landed_source_decodes_back() {
        let path = PoolRefV1 { offset: PodU16::new(513), len: PodU16::new(14) };
        let owner = ValueRef { source: ValueSource::Input, index: 0 };
        let mint = ValueRef { source: ValueSource::Output, index: 1 };
        let sources = [
            LandedSource::Field { event: 1, path },
            LandedSource::Sum { event: 0, path },
            LandedSource::Count { event: 2 },
            LandedSource::Increase { owner, mint },
            LandedSource::Decrease { owner, mint },
        ];

        sources.into_iter().for_each(|source| assert_eq!(LandedV1::new(3, source).source(), Ok(source)));
    }

    /// Type `k` is a struct of `k` fields of the types before it, so it expands to about `2^k`
    /// nodes while the tables grow linearly.
    fn shared_chain(levels: u8) -> Vec<u8> {
        let mut fixture = crate::test_support::Fixture::system_transfer();
        let name = fixture.text(b"f");
        fixture.event_fields = (0..levels).map(|level| EventFieldV1 { name, field_type: level }).collect();
        fixture.event_types = core::iter::once(EventTypeV1::new(EventType::Struct(RangeV1::default())))
            .chain((1..=levels).map(|level| EventTypeV1::new(EventType::Struct(RangeV1 { first: 0, count: level }))))
            .collect();
        let event_name = fixture.text(b"Shared");
        let program = ValueRefV1 { source: ValueSource::Address.into(), index: 0 };
        let fields = RangeV1 { first: 0, count: levels };
        fixture.events = vec![EventV1 { name: event_name, program, discriminator: [1; 8], fields }];

        fixture.build()
    }

    #[test]
    fn a_layout_that_shares_types_stays_within_its_node_budget() {
        assert!(Implementation::parse(&shared_chain(6)).is_ok());
        assert_eq!(Implementation::parse(&shared_chain(9)).err(), Some(SpecError::TooLarge));
        assert_eq!(Implementation::parse(&shared_chain(40)).err(), Some(SpecError::TooLarge));

        let bytes = shared_chain(40);
        let published = Implementation::parse_published(&bytes).unwrap();
        assert_eq!(published.event_layout().err(), Some(SpecError::TooLarge));
    }

    #[test]
    fn an_event_condition_fills_the_six_bytes_of_its_arguments() {
        let condition = EventCondition { event: 2, filters: RangeV1 { first: 5, count: 3 } };

        assert_eq!(EventCondition::from_args(condition.to_args()), Ok(condition));
    }
}
