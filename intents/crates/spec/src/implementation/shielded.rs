//! A shielded recipe states what a spend does (`DESIGN.md`, 4.17): the notes that it creates, the
//! public amounts that it deposits, and the public amounts that it withdraws. Each is an instruction
//! of the pool, notes first, then deposits, then withdrawals. Spec 1.1 adds the protocol, the
//! counts, and the circuit, in the extension area.

use bytemuck::{Pod, Zeroable};

use super::account::AddressSource;
use super::flow::DocumentRefV1;
use super::segment::Segment;
use super::view::Implementation;
use super::wire::{RecipeKind, SegmentV1};
use crate::code::wire_code;
use crate::{SpecError, ValueRef, ValueSource};

wire_code! {
    pub enum ShieldedProtocol {
        /// Solana Privacy Rings, by Helius.
        PrivacyRings = 1,
    }
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct ShieldedDocV1 {
    pub protocol: u8,
    pub deposits: u8,
    pub withdrawals: u8,
    /// The circuit document that the spender proves with, at its exact version.
    pub circuit: DocumentRefV1,
}

/// What each instruction of a shielded recipe states.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ShieldedEntry {
    /// A note that the spend creates. Its account is the owner.
    Note,
    /// A public amount that the spend takes from its account into the pool.
    Deposit,
    /// A public amount that the spend pays from the pool to its account.
    Withdrawal,
}

impl Implementation<'_> {
    /// The protocol, the counts, and the circuit pin of a shielded recipe, or `None` for another
    /// recipe.
    pub fn shielded(&self) -> Result<Option<&ShieldedDocV1>, SpecError> {
        if self.recipe()? != RecipeKind::Shielded {
            return Ok(None);
        }

        crate::region::Region::new(self.extension()).fixed(0).map(Some)
    }

    pub fn shielded_protocol(&self) -> Result<Option<ShieldedProtocol>, SpecError> {
        self.shielded()?.map(|doc| ShieldedProtocol::try_from(doc.protocol)).transpose()
    }

    /// What the instruction at `index` states, or `None` past the last one.
    pub fn shielded_entry(&self, index: usize) -> Result<Option<ShieldedEntry>, SpecError> {
        let doc = self.shielded()?.ok_or(SpecError::BadRecipe)?;
        let count = self.instructions()?.len();
        let legs = usize::from(doc.deposits).checked_add(usize::from(doc.withdrawals)).ok_or(SpecError::BadRecipe)?;
        let notes = count.checked_sub(legs).ok_or(SpecError::BadRecipe)?;
        let deposits_end = notes.checked_add(usize::from(doc.deposits)).ok_or(SpecError::BadRecipe)?;

        Ok(match index {
            index if index >= count => None,
            index if index < notes => Some(ShieldedEntry::Note),
            index if index < deposits_end => Some(ShieldedEntry::Deposit),
            _ => Some(ShieldedEntry::Withdrawal),
        })
    }
}

/// The inputs of a shielded recipe that only its notes read, one bit for each input index. A
/// note's asset and amount are hidden by the pool, so they never go onchain: `verify_intent` gets
/// the intent with them blanked. An input that a deposit, a withdrawal, or an account reads is
/// public anyway, and stays.
impl Implementation<'_> {
    pub fn private_inputs(&self) -> Result<u64, SpecError> {
        if self.shielded()?.is_none() {
            return Ok(0);
        }

        let mut noted = 0u64;
        let mut public = 0u64;

        for (index, instruction) in self.instructions()?.iter().enumerate() {
            let read = inputs_of(self.instruction_segments(instruction)?)?;

            match self.shielded_entry(index)? {
                Some(ShieldedEntry::Note) => noted |= read,
                _ => public |= read,
            }
        }

        for account in self.accounts()? {
            public |= match account.address()? {
                AddressSource::Value(value) => bit(value)?,
                AddressSource::Static { .. } | AddressSource::HasOne { .. } => 0,
                AddressSource::Pda { program, seeds } => bit(program)? | inputs_of(self.seeds(seeds)?)?,
                AddressSource::Ata { owner, mint, token_program } => bit(owner)? | bit(mint)? | bit(token_program)?,
            };
        }

        Ok(noted & !public)
    }
}

fn inputs_of(segments: &[SegmentV1]) -> Result<u64, SpecError> {
    segments.iter().try_fold(0u64, |read, segment| {
        Ok(read
            | match segment.decode()? {
                Segment::Reference { value, .. } => bit(value)?,
                Segment::Literal(_) | Segment::AccountBytes { .. } => 0,
            })
    })
}

/// The input's bit. An interface with more than 64 inputs has no private input to track, so it
/// fails rather than read as public.
fn bit(value: ValueRef) -> Result<u64, SpecError> {
    match value.source {
        ValueSource::Input => 1u64.checked_shl(u32::from(value.index)).ok_or(SpecError::BadIndex),
        ValueSource::None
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
        | ValueSource::StatedBuild => Ok(0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_is_pinned() {
        assert_eq!(core::mem::size_of::<ShieldedDocV1>(), 3 + 74);
    }
}
