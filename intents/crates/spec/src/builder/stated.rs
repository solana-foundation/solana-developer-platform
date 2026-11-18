//! The build of a stated intent, which a recipe's builder takes as `{builder.intent}` (`DESIGN.md`,
//! 4.7). A builder under CPI returns only a hash, so the planner builds the stated intent at the top
//! level and passes the result. The recipe's builder checks it against the stated intent's own
//! builder, and the registry renders the stated intent's message from its outputs.
//!
//! allow-verbose: the planner writes these bytes, and a builder and the registry read them.
//!
//! A build is four lists, each behind a `u32` count of items: the instruction section in compact form
//! (`compact.rs`), the builder's bumps, the accounts of its last `MoreAccounts` round in 32 bytes
//! each, and the outputs in borsh. A static recipe's build has only outputs.
//!
//! A flow's build is a `u32` count of steps, then for each step its intent, then its build. A step's
//! intent is [`DERIVED`] and the exact versions of its documents (`StepVersions`), when the flow
//! binds every input of the step, or [`CARRIED`] and the intent behind a `u32` length.

use crate::{SpecError, StepVersions};

/// A step whose intent derives from the flow (`sdp_intents_spec::DerivedStepIntent`).
pub const DERIVED: u8 = 0;
/// A step that carries its whole intent.
pub const CARRIED: u8 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StatedBuild<'a> {
    pub section: &'a [u8],
    pub bumps: &'a [u8],
    pub extra_accounts: &'a [[u8; 32]],
    pub outputs: &'a [u8],
}

/// One step of a stated flow: its intent, and its build.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StatedStep<'a> {
    pub intent: StepIntent<'a>,
    pub build: StatedBuild<'a>,
}

/// A step's intent as a stated flow holds it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StepIntent<'a> {
    Derived(StepVersions),
    Carried(&'a [u8]),
}

impl<'a> StepIntent<'a> {
    /// A step's intent after its form byte, as a witnessed flow's step holds it: [`DERIVED`] and
    /// the exact versions, or [`CARRIED`] and the whole intent.
    pub fn read_tagged(bytes: &'a [u8]) -> Result<Self, SpecError> {
        match bytes.split_first() {
            Some((&DERIVED, versions)) => {
                let versions: &[u8; StepVersions::LEN] = versions.try_into().map_err(|_| SpecError::LengthMismatch)?;

                Ok(Self::Derived(StepVersions::from_bytes(versions)))
            }
            Some((&CARRIED, intent)) => Ok(Self::Carried(intent)),
            Some(_) => Err(SpecError::BadCode),
            None => Err(SpecError::Truncated),
        }
    }
}

impl<'a> StatedBuild<'a> {
    /// The build of a stated intent that is no flow. Nothing may follow it.
    pub fn read(bytes: &'a [u8]) -> Result<Self, SpecError> {
        let mut reader = Lists(bytes);
        let build = reader.build()?;

        match reader.0.is_empty() {
            true => Ok(build),
            false => Err(SpecError::LengthMismatch),
        }
    }
}

/// The steps of a stated flow's build, in order.
pub struct StatedSteps<'a> {
    remaining: u32,
    lists: Lists<'a>,
}

impl<'a> StatedSteps<'a> {
    pub fn read(bytes: &'a [u8]) -> Result<Self, SpecError> {
        let (count, rest) = bytes.split_first_chunk::<4>().ok_or(SpecError::Truncated)?;

        Ok(Self { remaining: u32::from_le_bytes(*count), lists: Lists(rest) })
    }

    pub fn len(&self) -> u32 {
        self.remaining
    }

    pub fn is_empty(&self) -> bool {
        self.remaining == 0
    }
}

impl<'a> Iterator for StatedSteps<'a> {
    type Item = Result<StatedStep<'a>, SpecError>;

    /// After the last step, the bytes must end.
    fn next(&mut self) -> Option<Self::Item> {
        let Some(remaining) = self.remaining.checked_sub(1) else {
            let trailing = !self.lists.0.is_empty();
            self.lists.0 = &[];

            return trailing.then_some(Err(SpecError::LengthMismatch));
        };
        self.remaining = remaining;

        let step = self.lists.step_intent().and_then(|intent| Ok(StatedStep { intent, build: self.lists.build()? }));

        if step.is_err() {
            self.remaining = 0;
            self.lists.0 = &[];
        }

        Some(step)
    }
}

struct Lists<'a>(&'a [u8]);

impl<'a> Lists<'a> {
    /// `item_len` bytes for each item that the `u32` count names.
    fn list(&mut self, item_len: usize) -> Result<&'a [u8], SpecError> {
        let (count, rest) = self.0.split_first_chunk::<4>().ok_or(SpecError::Truncated)?;
        let len = usize::try_from(u32::from_le_bytes(*count))
            .ok()
            .and_then(|count| count.checked_mul(item_len))
            .ok_or(SpecError::OutOfBounds)?;
        let (items, rest) = rest.split_at_checked(len).ok_or(SpecError::Truncated)?;
        self.0 = rest;

        Ok(items)
    }

    fn step_intent(&mut self) -> Result<StepIntent<'a>, SpecError> {
        let (form, rest) = self.0.split_first().ok_or(SpecError::Truncated)?;
        self.0 = rest;

        match *form {
            DERIVED => {
                let (versions, rest) =
                    self.0.split_first_chunk::<{ StepVersions::LEN }>().ok_or(SpecError::Truncated)?;
                self.0 = rest;

                Ok(StepIntent::Derived(StepVersions::from_bytes(versions)))
            }
            CARRIED => self.list(1).map(StepIntent::Carried),
            _ => Err(SpecError::BadCode),
        }
    }

    fn build(&mut self) -> Result<StatedBuild<'a>, SpecError> {
        let section = self.list(1)?;
        let bumps = self.list(1)?;
        let (extra_accounts, []) = self.list(32)?.as_chunks::<32>() else { return Err(SpecError::Truncated) };
        let outputs = self.list(1)?;

        Ok(StatedBuild { section, bumps, extra_accounts, outputs })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listed(bytes: &[u8], item_len: usize) -> Vec<u8> {
        [&u32::try_from(bytes.len().checked_div(item_len).unwrap()).unwrap().to_le_bytes()[..], bytes].concat()
    }

    fn build(outputs: &[u8]) -> Vec<u8> {
        [listed(&[7], 1), listed(&[255], 1), listed(&[9; 32], 32), listed(outputs, 1)].concat()
    }

    #[test]
    fn reads_a_build_and_refuses_trailing_bytes() {
        let bytes = build(&[1, 2]);
        let read = StatedBuild::read(&bytes).unwrap();

        assert_eq!(read, StatedBuild { section: &[7], bumps: &[255], extra_accounts: &[[9; 32]], outputs: &[1, 2] });
        assert_eq!(StatedBuild::read(&[bytes.as_slice(), &[0]].concat()), Err(SpecError::LengthMismatch));
        assert_eq!(StatedBuild::read(&bytes[..bytes.len() - 1]), Err(SpecError::Truncated));
    }

    #[test]
    fn reads_each_step_of_a_flow_and_refuses_trailing_bytes() {
        let versions = StepVersions::from_bytes(&[1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0]);
        let derived = [&[DERIVED][..], &versions.to_bytes()].concat();
        let carried = [&[CARRIED][..], &listed(&[2], 1)].concat();
        let steps = [2u32.to_le_bytes().to_vec(), derived, build(&[3]), carried, build(&[4])].concat();
        let read: Vec<StatedStep<'_>> = StatedSteps::read(&steps).unwrap().collect::<Result<_, _>>().unwrap();

        assert_eq!(
            read.iter().map(|step| (step.intent, step.build.outputs)).collect::<Vec<_>>(),
            [(StepIntent::Derived(versions), &[3][..]), (StepIntent::Carried(&[2]), &[4])]
        );
        assert_eq!(versions.interface.minor.get(), 2);

        let trailing = [steps.as_slice(), &[0]].concat();
        assert_eq!(StatedSteps::read(&trailing).unwrap().last(), Some(Err(SpecError::LengthMismatch)));
    }
}
