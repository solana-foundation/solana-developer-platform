//! `solana.org/sdp.registry.unapprove`: the interface's approve authority withdraws an approval. An id
//! with a version, such as `solana.org/bpf.program.upgrade@1.1.0`, withdraws that version's approval. An id
//! without one takes the implementation off the interface's list, so no version stays approved, and
//! the rent of its place in the list goes to the authority.

use anchor_lang::prelude::*;
use anchor_lang::InstructionData;
use sdp_intents_builder::Build;

use super::build_approve_v1::BuildRegistryChangeV1;
use super::build_approve_v1::{Approval, BuildApprovalV1Args};
use crate::builder::accounts::push_instruction;
use crate::builder::document_id::DocumentId;
use crate::builder::refusal::{finish, Refusal, Stop};
use crate::builder::text::approved_text;
use crate::builder::version_args;

pub fn build_unapprove_v1(ctx: &mut Context<BuildRegistryChangeV1>, args: BuildApprovalV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let header_size = <BuildRegistryChangeV1 as TryAccounts>::HEADER_SIZE;
    let mut build = Build::new(ctx.program_id, header_size, &remaining, args.bumps)?;

    finish(unapprove(&mut build, ctx.accounts.authority.address(), &args), build)
}

fn unapprove(
    build: &mut Build<'_>,
    authority: &Address,
    args: &BuildApprovalV1Args<'_>,
) -> core::result::Result<(), Stop> {
    let implementation_id = DocumentId::parse(args.implementation)?;
    let Some(approval) = Approval::find(build, args.interface, &implementation_id)? else { return Ok(()) };
    approval.require_approve_authority(authority)?;

    let implementation = approval.implementation.index()?;
    let listed = approval.listed()?;

    let Some(version) = implementation_id.version else {
        if !listed {
            return Err(Refusal::NotApproved.into());
        }

        build.output_bytes(approved_text(&implementation, false, |_, approved| approved).as_bytes())?;
        let accounts = crate::accounts::UnapproveImplementation {
            authority: *authority,
            organization: *approval.organization.address(),
            interface_index: *approval.interface.address(),
            implementation_index: *approval.implementation.address(),
            recipient: *authority,
        };

        return push_instruction(build, &accounts, &crate::instruction::UnapproveImplementation {}.data());
    };

    let entry = implementation.live_entry(&version).map_err(|_| Refusal::VersionNotLive)?;

    // An implementation off the list keeps the approved bit of each version, which a later approval
    // of any version would revive. So a set bit is clearable whether or not the list holds it (F10).
    if !entry.approved.get() {
        return Err(Refusal::NotApproved.into());
    }

    let approved =
        approved_text(&implementation, true, |entry_version, approved| approved && *entry_version != version);
    build.output_bytes(approved.as_bytes())?;
    let data = crate::instruction::UnapproveVersion { args: version_args(&version) }.data();

    push_instruction(build, &approval.version_accounts(authority), &data)
}
