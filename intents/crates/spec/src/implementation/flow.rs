//! A flow recipe (`DESIGN.md`, 4.19): steps that each name an interface, with conditions on chain
//! state. Spec 1.1 adds it. The flow's fixed part is the document's extension area, and its tables
//! lie in the body, as every table does.

use bytemuck::{Pod, Zeroable};

use super::view::Implementation;
use crate::code::wire_code;
use crate::counts::check_index;
use crate::{DocumentIdV1, PoolRefV1, RangeV1, SpecError, TableRefV1, ValueRef, ValueRefV1, ValueSource};

wire_code! {
    pub enum ConditionKind {
        /// `args` are the account.
        Exists = 1,
        Absent = 2,
        /// `args` are the owner, the mint, and the minimum, in base units.
        Balance = 3,
        /// As `Balance`, for the owner's unspent notes in a privacy ring.
        PrivateBalance = 4,
        /// `args` are the nullifiers that a step's plan fixed. Holds when a transaction spent them.
        Spent = 5,
        /// `args` hold an `EventCondition`: an event, and filters on its fields. Holds when a
        /// transaction after the flow's last landed step emitted a matching event. Spec 1.3 adds it.
        Event = 6,
    }
}

wire_code! {
    pub enum Submitter {
        /// The step's signers approve it.
        Signer = 0,
        /// The step needs no approval, and only the owner's keys can build it.
        Owner = 1,
        /// The step needs no approval, and anyone can build it.
        Anyone = 2,
    }
}

/// A step's `ready` or `done` names no condition.
pub const NO_CONDITION: u8 = u8::MAX;

/// The facts that a step's plan fixes, by `StepFact` index.
pub const STEP_FACT_NULLIFIERS: u8 = 0;

/// A `StepOutput` or `StepFact` value names its step in the high five bits of its index and the
/// output or the fact in the low three.
const STEP_SHIFT: u8 = 3;
const PER_STEP: u8 = 1 << STEP_SHIFT;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct FlowDocV1 {
    pub steps: TableRefV1,
    pub step_inputs: TableRefV1,
    pub conditions: TableRefV1,
    /// The worst tier of the step implementations. The service refuses a step above it, so a new
    /// step version cannot raise the tier that the interface approved.
    pub max_tier: u8,
}

/// An interface or an implementation that a step names. `name` holds its name, such as
/// `private.shield`, because the id holds only its hash. An empty name names no document.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct DocumentRefV1 {
    pub id: DocumentIdV1,
    pub name: PoolRefV1,
}

/// An input of a step's interface, by name, and its value. A step lists its interface's inputs in
/// order.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct StepInputV1 {
    pub name: PoolRefV1,
    pub value: ValueRefV1,
}

/// The version of each id is the lowest that the step accepts, as for `implements`.
#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct StepV1 {
    pub name: PoolRefV1,
    pub interface: DocumentRefV1,
    pub implementation: DocumentRefV1,
    pub inputs: RangeV1,
    pub ready: u8,
    pub done: u8,
    /// Empty when the step leaves nothing to recover.
    pub recover: DocumentRefV1,
    /// The implementation that recovers, pinned as a step's is. Empty exactly when `recover` is.
    pub recover_implementation: DocumentRefV1,
    pub recover_inputs: RangeV1,
    pub submitter: u8,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct ConditionV1 {
    pub kind: u8,
    /// An unused argument has source `None`.
    pub args: [ValueRefV1; 3],
    pub message: PoolRefV1,
}

impl DocumentRefV1 {
    pub fn is_empty(&self) -> bool {
        self.name.len.get() == 0
    }
}

/// The step and the output or fact of a `StepOutput` or `StepFact` value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StepValue {
    pub step: u8,
    pub item: u8,
}

impl StepValue {
    pub fn of(value: ValueRef) -> Option<Self> {
        matches!(value.source, ValueSource::StepOutput | ValueSource::StepFact)
            .then_some(Self { step: value.index >> STEP_SHIFT, item: value.index % PER_STEP })
    }

    pub fn index(self) -> Option<u8> {
        (self.item < PER_STEP).then(|| self.step.checked_mul(PER_STEP)).flatten().map(|base| base | self.item)
    }
}

/// A flow's tier as its author states it. Nothing in the document proves it from the steps, so it
/// has no order against a tier that a recipe kind fixes, and an approval cannot rest on it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DeclaredFlowTier(u8);

impl DeclaredFlowTier {
    pub fn claimed(self) -> u8 {
        self.0
    }
}

impl<'a> Implementation<'a> {
    /// The flow tables, when the recipe is a flow.
    pub fn flow(&self) -> Result<Option<&'a FlowDocV1>, SpecError> {
        if self.recipe()? != super::wire::RecipeKind::Flow {
            return Ok(None);
        }

        crate::region::Region::new(self.extension()).fixed(0).map(Some)
    }

    /// The recipe's trust tier, which the recipe kind fixes. A flow has none: its tier depends on
    /// the step implementations, which other documents hold.
    pub fn fixed_tier(&self) -> Result<Option<u8>, SpecError> {
        Ok(self.recipe()?.fixed_tier())
    }

    /// The tier that a flow's author states, or `None` for another recipe.
    pub fn declared_flow_tier(&self) -> Result<Option<DeclaredFlowTier>, SpecError> {
        Ok(self.flow()?.map(|flow| DeclaredFlowTier(flow.max_tier)))
    }

    pub fn steps(&self) -> Result<&'a [StepV1], SpecError> {
        self.flow_table(|flow| flow.steps)
    }

    pub fn conditions(&self) -> Result<&'a [ConditionV1], SpecError> {
        self.flow_table(|flow| flow.conditions)
    }

    pub fn step_inputs(&self, step: &StepV1) -> Result<&'a [StepInputV1], SpecError> {
        self.step_values(step.inputs)
    }

    pub fn recover_inputs(&self, step: &StepV1) -> Result<&'a [StepInputV1], SpecError> {
        self.step_values(step.recover_inputs)
    }

    /// The flow inputs that the step at `position` shows, one bit for each: the ones that it binds
    /// to an input of its own outside `step_private`. The flow's intent goes onchain at each step
    /// with every other input blanked, so no step shows a flow input that its own transaction hides.
    pub fn shown_flow_inputs(&self, position: u8, recovery: bool, step_private: u64) -> Result<u64, SpecError> {
        let step = self.steps()?.get(usize::from(position)).ok_or(SpecError::BadIndex)?;
        let inputs = match recovery {
            false => self.step_inputs(step)?,
            true => self.recover_inputs(step)?,
        };

        inputs.iter().zip(0u8..).try_fold(0u64, |shown, (input, index)| {
            let private = step_private.checked_shr(u32::from(index)).is_some_and(|bits| bits & 1 == 1);
            let value = ValueRef::try_from(input.value)?;

            Ok(match value.source {
                ValueSource::Input if !private => {
                    shown | 1u64.checked_shl(u32::from(value.index)).ok_or(SpecError::BadIndex)?
                }
                ValueSource::None
                | ValueSource::Input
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
                | ValueSource::StatedBuild => shown,
            })
        })
    }

    /// The condition at `index`, or `None` for `NO_CONDITION`.
    /// The message of a condition, which can name the payers, its event's fields, and its outcome's
    /// landed outputs.
    pub fn condition_message(&self, condition: &ConditionV1) -> Result<crate::template::Template<'a>, SpecError> {
        let message = self.text(condition.message)?;

        Ok(crate::template::Template::unchecked(message, crate::template::TemplateScope::CONDITION))
    }

    /// Binds the implementation's name and the name of each document that a step names to their
    /// hashes, and returns the implementation's name.
    pub fn bind_names<H: crate::name::NameHasher>(&self) -> Result<crate::name::DocumentName<'a>, SpecError> {
        for step in self.steps()? {
            for document in [step.interface, step.implementation, step.recover, step.recover_implementation] {
                let name = self.text(document.name)?;

                if !name.is_empty() {
                    crate::name::DocumentName::bind::<H>(name, &document.id)?;
                }
            }
        }

        self.bound_name::<H>()
    }

    pub fn condition(&self, index: u8) -> Result<Option<&'a ConditionV1>, SpecError> {
        if index == NO_CONDITION {
            return Ok(None);
        }

        self.conditions()?.get(usize::from(index)).map(Some).ok_or(SpecError::OutOfBounds)
    }

    fn step_values(&self, range: RangeV1) -> Result<&'a [StepInputV1], SpecError> {
        let values = self.flow_table(|flow| flow.step_inputs)?;

        values.get(range.within(values.len())?).ok_or(SpecError::OutOfBounds)
    }

    fn flow_table<T: Pod>(&self, table: impl Fn(&FlowDocV1) -> TableRefV1) -> Result<&'a [T], SpecError> {
        match self.flow()? {
            Some(flow) => self.table(table(flow)),
            None => Ok(&[]),
        }
    }

    /// Each step names an interface, a value for each of its inputs, conditions that exist, and
    /// only steps before it. A condition names steps that exist.
    pub(super) fn validate_flow(&self, literals: usize) -> Result<(), SpecError> {
        let steps = self.steps()?;

        let declared = self.declared_flow_tier()?.ok_or(SpecError::BadRecipe)?;

        if steps.is_empty() || !(1..=super::wire::MAX_TIER).contains(&declared.claimed()) {
            return Err(SpecError::BadRecipe);
        }

        steps.iter().zip(0u8..).try_for_each(|(step, position)| self.check_step(step, position, literals))?;
        self.conditions()?.iter().try_for_each(|condition| self.check_condition(condition, steps.len(), literals))
    }

    fn check_step(&self, step: &StepV1, position: u8, literals: usize) -> Result<(), SpecError> {
        self.text(step.name)?;
        Submitter::try_from(step.submitter)?;

        if step.interface.is_empty()
            || step.implementation.is_empty()
            || (step.recover.is_empty() && step.recover_inputs.count > 0)
            || step.recover.is_empty() != step.recover_implementation.is_empty()
        {
            return Err(SpecError::BadRecipe);
        }

        [step.interface, step.implementation, step.recover, step.recover_implementation]
            .iter()
            .try_for_each(|document| check_reference_name(self.text(document.name)?))?;

        [step.ready, step.done].into_iter().try_for_each(|index| self.condition(index).map(|_| ()))?;

        let earlier = usize::from(position);
        self.step_inputs(step)?.iter().chain(self.recover_inputs(step)?).try_for_each(|input| {
            self.text(input.name)?;
            check_step_value(ValueRef::try_from(input.value)?, earlier, literals)
        })
    }

    fn check_condition(&self, condition: &ConditionV1, steps: usize, literals: usize) -> Result<(), SpecError> {
        self.condition_message(condition)?.parts().try_for_each(|part| part.map(|_| ()))?;

        if ConditionKind::try_from(condition.kind)? == ConditionKind::Event {
            let event = super::landed::EventCondition::from_args(condition.args)?;
            self.check_event_condition(event)?;

            return self
                .event_filters(event.filters)?
                .iter()
                .try_for_each(|filter| check_step_value(ValueRef::try_from(filter.value)?, steps, literals));
        }

        let args = condition.args.map(ValueRef::try_from);
        let [first, second, third] = args;
        let (first, second, third) = (first?, second?, third?);

        let used = match ConditionKind::try_from(condition.kind)? {
            ConditionKind::Exists | ConditionKind::Absent => 1,
            ConditionKind::Balance | ConditionKind::PrivateBalance => 3,
            ConditionKind::Spent => {
                let fact = StepValue::of(first).filter(|_| first.source == ValueSource::StepFact);

                if fact.is_none_or(|fact| fact.item != STEP_FACT_NULLIFIERS) {
                    return Err(SpecError::BadIndex);
                }

                1
            }
            ConditionKind::Event => return Err(SpecError::BadCode),
        };

        [first, second, third].into_iter().enumerate().try_for_each(|(place, value)| match place < used {
            true => check_step_value(value, steps, literals),
            false => check_none(value),
        })
    }
}

/// A step value names an input, a payer, a literal, or a step before `steps`.
fn check_step_value(value: ValueRef, steps: usize, literals: usize) -> Result<(), SpecError> {
    match value.source {
        ValueSource::None => check_none(value),
        ValueSource::Input => Ok(()),
        ValueSource::Payer if value.index <= 1 => Ok(()),
        ValueSource::Literal => check_index(value.index, literals),
        ValueSource::StepOutput | ValueSource::StepFact => {
            StepValue::of(value).ok_or(SpecError::BadIndex).and_then(|step| check_index(step.step, steps))
        }
        ValueSource::Output
        | ValueSource::Payer
        | ValueSource::Account
        | ValueSource::Address
        | ValueSource::Bumps
        | ValueSource::IntentInterface
        | ValueSource::IntentImplementation
        | ValueSource::StatedBuild => Err(SpecError::BadIndex),
    }
}

/// An empty name names no document. Any other is an id part.
fn check_reference_name(name: &[u8]) -> Result<(), SpecError> {
    match name.is_empty() {
        true => Ok(()),
        false => crate::name::check_id_part(name).map(|_| ()),
    }
}

fn check_none(value: ValueRef) -> Result<(), SpecError> {
    if value.source != ValueSource::None || value.index != 0 {
        return Err(SpecError::BadIndex);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::mem::size_of;

    #[test]
    fn entry_layouts_are_pinned() {
        assert_eq!(size_of::<FlowDocV1>(), 10);
        assert_eq!(size_of::<DocumentRefV1>(), 74);
        assert_eq!(size_of::<StepV1>(), 307);
        assert_eq!(size_of::<ConditionV1>(), 11);
        assert_eq!(size_of::<StepInputV1>(), 6);
    }

    #[test]
    fn a_step_value_packs_its_step_and_item() {
        let value = StepValue { step: 2, item: STEP_FACT_NULLIFIERS };
        let index = value.index().unwrap();

        assert_eq!(index, 16);
        assert_eq!(StepValue::of(ValueRef { source: ValueSource::StepFact, index }), Some(value));
        assert_eq!(StepValue { step: 0, item: 8 }.index(), None);
    }
}
