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

/// The span of the built instructions, and the whole segment around it.
pub struct Segment {
    pub built: Range<usize>,
    pub whole: Range<usize>,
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

/// True when an instruction outside `segment` names `address`. A registry instruction that checks
/// intents does not count, because it names its implementation's accounts readonly.
pub fn named_outside(sysvar: &SysvarInstructions, segment: &Range<usize>, address: &Address) -> bool {
    (0..sysvar.num_instructions()).filter(|position| !segment.contains(position)).any(|position| {
        sysvar.load_instruction_at(position).is_ok_and(|instruction| {
            !checks_intents(&instruction)
                && (0..instruction.num_account_metas()).any(|account| {
                    instruction.get_instruction_account_at(account).is_ok_and(|meta| meta.key == *address)
                })
        })
    })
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

/// A registry instruction other than an administration instruction. The registry builder builds
/// administration instructions, such as an approval, so they can be an intent's instructions.
fn checks_intents(instruction: &IntrospectedInstruction<'_>) -> bool {
    use crate::instruction as registry;

    const ADMINISTRATION: [&[u8]; 15] = [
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
