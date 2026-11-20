//! Where the instructions are that `verify_intent` checks.
//!
//! `verify_intent` is a top-level instruction, and its segment is the instructions right after it:
//! the Lighthouse snapshots, the built instructions, then the Lighthouse assertions. Its layout
//! states each count, and the counts must be the ones that the implementation, the builder, and the
//! postconditions give. So a signer finds each intent's instructions from the `verify_intent`
//! instructions alone. Instructions outside
//! every segment are unverified, and the signer reads them as they are.
//!
//! `verify_intent` runs before its segment, so a builder that it calls reads the state that the
//! simulation read: the state after the instructions before `verify_intent`.

use core::ops::Range;

use anchor_lang::prelude::*;
use pinocchio::sysvars::instructions::IntrospectedInstruction;
use solana_instruction::syscalls::get_stack_height;

use crate::error::RegistryError;
use crate::state::spec_address;

const TRANSACTION_LEVEL_STACK_HEIGHT: usize = 1;

/// The built instructions of a segment. [`BuiltSpan::new`] is its one constructor, and it refuses
/// an instruction that can write the segment's Lighthouse memory: a Lighthouse instruction, or one
/// that names the memory account and could pass it to Lighthouse by CPI. The memory holds the
/// snapshots that the assertions compare against, so a span that rewrites them passes any bound.
pub struct BuiltSpan(Range<usize>);

impl BuiltSpan {
    /// `memory` is the address that the segment's snapshots write, or `None` with no snapshots.
    pub fn new(sysvar: &SysvarInstructions, first: usize, len: usize, memory: Option<&Address>) -> Result<Self> {
        let range = span(sysvar, first, len)?;

        for position in range.clone() {
            let instruction = sysvar.load_instruction_at(position)?;
            let lighthouse = instruction.get_program_id().as_ref() == sdp_intents_lighthouse::LIGHTHOUSE_PROGRAM.0;
            let names_memory = match memory {
                Some(memory) => names(&instruction, memory)?,
                None => false,
            };

            require!(!lighthouse && !names_memory, RegistryError::GuardMemoryInSpan);
        }

        Ok(Self(range))
    }

    pub fn range(&self) -> &Range<usize> {
        &self.0
    }
}

fn names(instruction: &IntrospectedInstruction<'_>, address: &Address) -> Result<bool> {
    for account in 0..instruction.num_account_metas() {
        if instruction.get_instruction_account_at(account)?.key == *address {
            return Ok(true);
        }
    }

    Ok(false)
}

/// Fails unless `verify_intent` runs as a top-level instruction.
pub fn check_top_level(sysvar: &SysvarInstructions) -> Result<()> {
    require!(get_stack_height() == TRANSACTION_LEVEL_STACK_HEIGHT, RegistryError::NotTopLevel);

    let program = sysvar.load_instruction_at(current(sysvar))?;
    require!(*program.get_program_id() == crate::ID, RegistryError::NotTopLevel);

    Ok(())
}

/// The position after `verify_intent`.
pub fn first_after(sysvar: &SysvarInstructions) -> Result<usize> {
    current(sysvar).checked_add(1).ok_or(ProgramError::ArithmeticOverflow)
}

/// The positions of `len` instructions from `first`. A registry instruction that checks intents
/// among them would put one intent's instructions inside another's segment, so it fails.
pub fn span(sysvar: &SysvarInstructions, first: usize, len: usize) -> Result<Range<usize>> {
    let end = first.checked_add(len).ok_or(ProgramError::ArithmeticOverflow)?;
    require!(end <= sysvar.num_instructions(), RegistryError::SpanPastEnd);

    let registry_inside = (first..end)
        .any(|position| sysvar.load_instruction_at(position).is_ok_and(|instruction| checks_intents(&instruction)));

    require!(!registry_inside, RegistryError::RegistryInstructionInSpan);

    Ok(first..end)
}

/// Each account of the instructions in `range` with the role that `roles` gives it, in order.
/// `roles` holds one role for each account.
pub fn named(
    sysvar: &SysvarInstructions,
    range: &Range<usize>,
    mut roles: impl Iterator<Item = sdp_intents_spec::AccountRole>,
) -> Result<alloc::vec::Vec<sdp_intents_lighthouse::Meta>> {
    let mut named = alloc::vec::Vec::new();

    for position in range.clone() {
        let instruction = sysvar.load_instruction_at(position)?;

        for account in 0..instruction.num_account_metas() {
            let address = spec_address(&instruction.get_instruction_account_at(account)?.key);
            let role = roles.next().ok_or(RegistryError::WrongBuilderRoles)?;

            named.push(sdp_intents_lighthouse::Meta { address, role });
        }
    }

    Ok(named)
}

fn current(sysvar: &SysvarInstructions) -> usize {
    usize::from(sysvar.load_current_index())
}

/// A registry instruction other than an administration instruction or a change to a labels list.
/// Those can be an intent's instructions, such as an approval that the registry builder builds.
fn checks_intents(instruction: &IntrospectedInstruction<'_>) -> bool {
    use crate::instruction as registry;

    const ADMINISTRATION: [&[u8]; 17] = [
        registry::AddLabels::DISCRIMINATOR,
        registry::RemoveLabels::DISCRIMINATOR,
        registry::ApproveImplementation::DISCRIMINATOR,
        registry::UnapproveImplementation::DISCRIMINATOR,
        registry::ApproveVersion::DISCRIMINATOR,
        registry::UnapproveVersion::DISCRIMINATOR,
        registry::SetHead::DISCRIMINATOR,
        registry::Remove::DISCRIMINATOR,
        registry::SetDeprecation::DISCRIMINATOR,
        registry::SetUpdateAuthority::DISCRIMINATOR,
        registry::SetApproveAuthority::DISCRIMINATOR,
        registry::SetApprovalPolicy::DISCRIMINATOR,
        registry::SetOrganizationAuthority::DISCRIMINATOR,
        registry::Publish::DISCRIMINATOR,
        registry::CreateInterface::DISCRIMINATOR,
        registry::CreateImplementation::DISCRIMINATOR,
        registry::CreateCircuit::DISCRIMINATOR,
    ];

    *instruction.get_program_id() == crate::ID
        && !ADMINISTRATION.iter().any(|discriminator| instruction.get_instruction_data().starts_with(discriminator))
}
