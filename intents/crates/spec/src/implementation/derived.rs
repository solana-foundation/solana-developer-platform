//! A flow step's intent, derived from the flow (`DESIGN.md`, 4.19). When the flow binds every input
//! of a step to an input of its own intent, a literal, or nothing, the step's intent follows from
//! the flow intent and the step's exact versions. A stated flow then carries 12 bytes for the step
//! in place of the whole intent. The bytes are the ones that `sdp-intents-compiler` writes for the
//! same intent.

use bytemuck::bytes_of;

use super::view::Implementation;
use crate::wire::PodU16;
use crate::wire::{DocumentHeaderV1, DocumentIdV1, DocumentKind, IntentDocV1, SemverV1, MAGIC, SPEC_MAJOR};
use crate::Intent;
use crate::{PoolRefV1, SpecError, TableRefV1, ValueRef, ValueSource};

const FIXED_LEN: usize = core::mem::size_of::<IntentDocV1>();
const POOL_REF_LEN: usize = core::mem::size_of::<PoolRefV1>();

/// The exact versions of a step's interface and implementation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StepVersions {
    pub interface: SemverV1,
    pub implementation: SemverV1,
}

impl StepVersions {
    pub const LEN: usize = 12;

    pub fn to_bytes(self) -> [u8; Self::LEN] {
        let mut bytes = [0; Self::LEN];
        let (interface, implementation) = bytes.split_at_mut(6);
        interface.copy_from_slice(bytes_of(&self.interface));
        implementation.copy_from_slice(bytes_of(&self.implementation));

        bytes
    }

    pub fn from_bytes(bytes: &[u8; Self::LEN]) -> Self {
        let (interface, implementation) = bytes.split_at(6);

        Self {
            interface: bytemuck::pod_read_unaligned(interface),
            implementation: bytemuck::pod_read_unaligned(implementation),
        }
    }
}

/// The intent of the flow's step at `binding.step` at `versions`. It holds the flow's options, and
/// each input that the flow binds. A payer, an earlier step's output, or any other value that only
/// a plan knows does not derive, so such a step carries its whole intent.
pub struct DerivedStepIntent<'a> {
    pub flow: Implementation<'a>,
    pub flow_intent: Intent<'a>,
    /// The step's position, from zero.
    pub step: u8,
    pub versions: StepVersions,
}

impl DerivedStepIntent<'_> {
    /// The length of the intent's bytes.
    pub fn byte_len(&self) -> Result<usize, SpecError> {
        let (count, pool) = self.inputs().try_fold((0usize, 0usize), |(count, pool), input| {
            Ok::<_, SpecError>((count.saturating_add(1), pool.saturating_add(input?.len())))
        })?;

        Ok(FIXED_LEN.saturating_add(count.saturating_mul(POOL_REF_LEN)).saturating_add(pool))
    }

    /// Writes the intent into `out`, which must hold exactly [`Self::byte_len`] bytes.
    pub fn write(&self, out: &mut [u8]) -> Result<(), SpecError> {
        let count = self.inputs().count();
        let table_len = count.checked_mul(POOL_REF_LEN).ok_or(SpecError::OutOfBounds)?;
        let pool_start = FIXED_LEN.checked_add(table_len).ok_or(SpecError::OutOfBounds)?;
        let (fixed, rest) = out.split_at_mut_checked(FIXED_LEN).ok_or(SpecError::Truncated)?;
        let (table, pool) = rest.split_at_mut_checked(table_len).ok_or(SpecError::Truncated)?;

        let mut at = 0usize;
        for (input, entry) in self.inputs().zip(table.as_chunks_mut::<POOL_REF_LEN>().0) {
            let input = input?;
            let end = at.checked_add(input.len()).ok_or(SpecError::OutOfBounds)?;
            pool.get_mut(at..end).ok_or(SpecError::Truncated)?.copy_from_slice(input);
            entry.copy_from_slice(bytes_of(&PoolRefV1 { offset: pod16(at)?, len: pod16(input.len())? }));
            at = end;
        }

        if at != pool.len() {
            return Err(SpecError::LengthMismatch);
        }

        fixed.copy_from_slice(bytes_of(&self.fixed(count, pool_start, out_len(pool_start, at)?)?));

        Ok(())
    }

    fn fixed(&self, count: usize, pool_start: usize, total: usize) -> Result<IntentDocV1, SpecError> {
        let flow = self.flow;
        let named = flow.steps()?.get(usize::from(self.step)).ok_or(SpecError::BadIndex)?;
        let pinned = |id: &DocumentIdV1, version: SemverV1| DocumentIdV1 { version, ..*id };
        let header = DocumentHeaderV1 {
            magic: MAGIC,
            spec_major: SPEC_MAJOR,
            spec_minor: 0,
            kind: DocumentKind::Intent.into(),
            body_len: pod16(total.checked_sub(DocumentHeaderV1::LEN).ok_or(SpecError::OutOfBounds)?)?,
            extension_len: PodU16::new(0),
        };

        Ok(IntentDocV1 {
            header,
            interface: pinned(&named.interface.id, self.versions.interface),
            implementation: pinned(&named.implementation.id, self.versions.implementation),
            flags: self.flow_intent.options()?.to_flags(),
            inputs: TableRefV1 {
                offset: pod16(FIXED_LEN)?,
                count: u8::try_from(count).map_err(|_| SpecError::OutOfBounds)?,
            },
            pool: PoolRefV1 {
                offset: pod16(pool_start)?,
                len: pod16(total.checked_sub(pool_start).ok_or(SpecError::OutOfBounds)?)?,
            },
        })
    }

    /// The value of each step input, in the step's order.
    fn inputs(&self) -> impl Iterator<Item = Result<&[u8], SpecError>> + '_ {
        let flow = self.flow;
        let inputs = flow
            .steps()
            .and_then(|steps| steps.get(usize::from(self.step)).ok_or(SpecError::BadIndex))
            .and_then(|step| flow.step_inputs(step));

        let (inputs, failed) = match inputs {
            Ok(inputs) => (inputs, None),
            Err(error) => (&[][..], Some(Err(error))),
        };

        failed.into_iter().chain(inputs.iter().map(move |input| self.bound(ValueRef::try_from(input.value)?)))
    }

    fn bound(&self, value: ValueRef) -> Result<&[u8], SpecError> {
        let flow = self.flow;

        match value.source {
            ValueSource::Input => self.flow_intent.input(value.index),
            ValueSource::Literal => {
                let literal = flow.literals()?.get(usize::from(value.index)).ok_or(SpecError::BadIndex)?;

                flow.text(literal.bytes)
            }
            ValueSource::None => Ok(&[0]),
            ValueSource::Output
            | ValueSource::Payer
            | ValueSource::Account
            | ValueSource::Address
            | ValueSource::Bumps
            | ValueSource::StepOutput
            | ValueSource::StepFact
            | ValueSource::IntentInterface
            | ValueSource::IntentImplementation
            | ValueSource::StatedBuild => Err(SpecError::BadRecipe),
        }
    }
}

fn out_len(pool_start: usize, pool_len: usize) -> Result<usize, SpecError> {
    pool_start.checked_add(pool_len).ok_or(SpecError::OutOfBounds)
}

fn pod16(value: usize) -> Result<PodU16, SpecError> {
    u16::try_from(value).map(PodU16::new).map_err(|_| SpecError::OutOfBounds)
}
