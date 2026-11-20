//! Which later version of an interface can follow an earlier one in the same major (`DESIGN.md`,
//! 4.8). An implementation binds the interface's inputs and outputs by position, and one that
//! implements `^1.2` binds every later 1.x. So a later version keeps every input, output, landed
//! output, and postcondition at its position. It adds only optional inputs, landed outputs, and
//! postconditions, which tighten the guarantees.
//!
//! The registry runs [`check_minor_successor`] when it publishes an interface, against the versions
//! on each side of the new one, and the compiler runs it against the catalog.

use super::view::Interface;
use super::wire::{InputV1, LandedOutputV1, OutputV1};
use crate::{PostConditionV1, SpecError, ValueRef, ValueRefV1, ValueSource};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CompatError {
    Spec(SpecError),
    /// The two versions are of other ids, of other majors, or not in order.
    NotSuccessor,
    /// An earlier input is not at its position with its name, type, and flags, or an added input is
    /// not optional.
    Inputs,
    /// The outputs differ. An implementation returns each output, so a minor version adds none.
    Outputs,
    LandedOutputs,
    PostConditions,
    /// The settlement or the read flag differs.
    Flags,
}

impl From<SpecError> for CompatError {
    fn from(error: SpecError) -> Self {
        Self::Spec(error)
    }
}

impl core::fmt::Display for CompatError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        let text = match self {
            Self::Spec(error) => return error.fmt(f),
            Self::NotSuccessor => "the versions are not of one id and one major, in order",
            Self::Inputs => "an earlier input moved or changed, or an added input is not optional",
            Self::Outputs => "the outputs changed",
            Self::LandedOutputs => "an earlier landed output moved or changed",
            Self::PostConditions => "an earlier postcondition moved or changed",
            Self::Flags => "the settlement or the read flag changed",
        };

        f.write_str(text)
    }
}

/// `later` follows `earlier` in one major without moving anything that an implementation binds.
pub fn check_minor_successor(earlier: &Interface<'_>, later: &Interface<'_>) -> Result<(), CompatError> {
    let (first, second) = (earlier.id(), later.id());
    let successor = first.publisher == second.publisher
        && first.name_hash == second.name_hash
        && first.version.major == second.version.major
        && first.version < second.version;

    if !successor {
        return Err(CompatError::NotSuccessor);
    }

    if earlier.fixed().flags != later.fixed().flags {
        return Err(CompatError::Flags);
    }

    let pair = Pair { earlier, later };
    let (earlier_inputs, later_inputs) = (earlier.inputs()?, later.inputs()?);
    let added_optional = later_inputs.get(earlier_inputs.len()..).unwrap_or_default().iter().all(InputV1::optional);

    check(pair.prefix(earlier_inputs, later_inputs, Pair::same_input)? && added_optional, CompatError::Inputs)?;

    let (earlier_outputs, later_outputs) = (earlier.outputs()?, later.outputs()?);
    let same_outputs = earlier_outputs.len() == later_outputs.len()
        && pair.prefix(earlier_outputs, later_outputs, Pair::same_output)?
        && pair.same_output_mints(earlier_outputs.len())?;
    check(same_outputs, CompatError::Outputs)?;

    let landed = pair.prefix(earlier.landed_outputs()?, later.landed_outputs()?, Pair::same_landed)?;
    check(landed, CompatError::LandedOutputs)?;

    let post_conditions =
        pair.prefix(earlier.post_conditions()?, later.post_conditions()?, Pair::same_post_condition)?;
    check(post_conditions, CompatError::PostConditions)
}

fn check(holds: bool, error: CompatError) -> Result<(), CompatError> {
    match holds {
        true => Ok(()),
        false => Err(error),
    }
}

/// Two versions, whose entries name values by index into tables that can grow, so two entries
/// compare by the values that they name.
#[derive(Clone, Copy)]
struct Pair<'e, 'l> {
    earlier: &'e Interface<'e>,
    later: &'l Interface<'l>,
}

impl Pair<'_, '_> {
    /// Each earlier entry is the later entry at its position.
    fn prefix<T>(
        self,
        earlier: &[T],
        later: &[T],
        same: impl Fn(Self, &T, &T) -> Result<bool, SpecError>,
    ) -> Result<bool, SpecError> {
        if later.len() < earlier.len() {
            return Ok(false);
        }

        earlier.iter().zip(later).try_fold(true, |holds, (first, second)| Ok(holds && same(self, first, second)?))
    }

    fn same_text(self, first: crate::PoolRefV1, second: crate::PoolRefV1) -> Result<bool, SpecError> {
        Ok(self.earlier.text(first)? == self.later.text(second)?)
    }

    fn same_input(self, first: &InputV1, second: &InputV1) -> Result<bool, SpecError> {
        Ok(self.same_text(first.name, second.name)?
            && first.value_type == second.value_type
            && first.flags == second.flags
            && self.same_value(first.amount_mint, second.amount_mint)?)
    }

    fn same_output(self, first: &OutputV1, second: &OutputV1) -> Result<bool, SpecError> {
        Ok(self.same_text(first.name, second.name)? && first.value_type == second.value_type)
    }

    fn same_output_mints(self, outputs: usize) -> Result<bool, SpecError> {
        (0..outputs).try_fold(true, |holds, index| {
            let index = u8::try_from(index).map_err(|_| SpecError::BadIndex)?;
            let (first, second) = (self.earlier.output_amount_mint(index)?, self.later.output_amount_mint(index)?);

            Ok(holds && self.same_value(first.into(), second.into())?)
        })
    }

    fn same_landed(self, first: &LandedOutputV1, second: &LandedOutputV1) -> Result<bool, SpecError> {
        Ok(self.same_text(first.name, second.name)?
            && first.value_type == second.value_type
            && self.same_value(first.amount_mint, second.amount_mint)?)
    }

    fn same_post_condition(self, first: &PostConditionV1, second: &PostConditionV1) -> Result<bool, SpecError> {
        let args =
            first.args.iter().zip(&second.args).try_fold(true, |holds, (first, second)| {
                Ok::<_, SpecError>(holds && self.same_value(*first, *second)?)
            })?;

        Ok(first.check == second.check
            && first.programs == second.programs
            && args
            && self.same_text(first.message, second.message)?)
    }

    /// An address or a literal compares by what it holds, and any other value by its index.
    fn same_value(self, first: ValueRefV1, second: ValueRefV1) -> Result<bool, SpecError> {
        let (first, second) = (ValueRef::try_from(first)?, ValueRef::try_from(second)?);

        if first.source != second.source {
            return Ok(false);
        }

        match first.source {
            ValueSource::Address => {
                let (earlier, later) = (self.earlier.addresses()?, self.later.addresses()?);
                let lookup = |table: &[crate::Address], index: u8| table.get(usize::from(index)).copied();

                Ok(lookup(earlier, first.index).is_some()
                    && lookup(earlier, first.index) == lookup(later, second.index))
            }
            ValueSource::Literal => {
                let (earlier, later) = (self.earlier.literals()?, self.later.literals()?);
                let (Some(first), Some(second)) =
                    (earlier.get(usize::from(first.index)), later.get(usize::from(second.index)))
                else {
                    return Ok(false);
                };

                Ok(first.value_type == second.value_type && self.same_text(first.bytes, second.bytes)?)
            }
            ValueSource::None
            | ValueSource::Input
            | ValueSource::Output
            | ValueSource::Payer
            | ValueSource::Account
            | ValueSource::Bumps
            | ValueSource::StepOutput
            | ValueSource::StepFact
            | ValueSource::IntentInterface
            | ValueSource::IntentImplementation
            | ValueSource::StatedBuild => Ok(first.index == second.index),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::InterfaceFixture;
    use crate::wire::InputV1;
    use crate::{PodU16, ValueType};

    fn at_minor(mut fixture: InterfaceFixture, minor: u16) -> Vec<u8> {
        fixture.version.minor = PodU16::new(minor);

        fixture.build()
    }

    fn follows(earlier: &[u8], later: &[u8]) -> Result<(), CompatError> {
        check_minor_successor(&Interface::parse(earlier).unwrap(), &Interface::parse(later).unwrap())
    }

    fn input(fixture: &mut InterfaceFixture, name: &[u8], optional: bool) -> InputV1 {
        let name = fixture.text(name);
        let value_type = ValueType::try_from(14).unwrap();

        InputV1::new(name, value_type, false, optional, ValueRefV1::default())
    }

    #[test]
    fn a_minor_version_adds_optional_inputs_and_postconditions() {
        let earlier = at_minor(InterfaceFixture::token_transfer(), 0);
        let mut later = InterfaceFixture::token_transfer();
        let note = input(&mut later, b"note", true);
        later.inputs.push(note);
        let tightened = *later.post_conditions.first().unwrap();
        later.post_conditions.push(tightened);

        assert_eq!(follows(&earlier, &at_minor(InterfaceFixture::token_transfer(), 1)), Ok(()));
        assert_eq!(follows(&earlier, &at_minor(later, 1)), Ok(()));
    }

    /// Before the check, a minor version could swap two inputs, and every implementation of the
    /// interface then passed each value where the other belongs.
    #[test]
    fn a_minor_version_keeps_every_input_at_its_position() {
        let earlier = at_minor(InterfaceFixture::token_transfer(), 0);

        let mut swapped = InterfaceFixture::token_transfer();
        swapped.inputs.swap(0, 1);
        assert_eq!(follows(&earlier, &at_minor(swapped, 1)), Err(CompatError::Inputs));

        let mut inserted = InterfaceFixture::token_transfer();
        let note = input(&mut inserted, b"note", true);
        inserted.inputs.insert(0, note);
        inserted.inputs.get_mut(4).unwrap().amount_mint = ValueRefV1 { source: ValueSource::Input.into(), index: 3 };
        assert_eq!(follows(&earlier, &at_minor(inserted, 1)), Err(CompatError::Inputs));

        let mut required = InterfaceFixture::token_transfer();
        let note = input(&mut required, b"note", false);
        required.inputs.push(note);
        assert_eq!(follows(&earlier, &at_minor(required, 1)), Err(CompatError::Inputs));

        let mut loosened = InterfaceFixture::token_transfer();
        loosened.post_conditions.remove(1);
        assert_eq!(follows(&earlier, &at_minor(loosened, 1)), Err(CompatError::PostConditions));
    }

    #[test]
    fn only_a_later_version_of_the_same_major_follows() {
        let earlier = at_minor(InterfaceFixture::token_transfer(), 1);
        let mut next_major = InterfaceFixture::token_transfer();
        next_major.version.major = PodU16::new(2);

        assert_eq!(follows(&earlier, &at_minor(InterfaceFixture::token_transfer(), 0)), Err(CompatError::NotSuccessor));
        assert_eq!(follows(&earlier, &next_major.build()), Err(CompatError::NotSuccessor));
    }
}
