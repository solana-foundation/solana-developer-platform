//! `solana.org/registry-unapprove`: the interface's approve authority withdraws an approval. An id
//! with a version, such as `solana.org/bpf-upgrade@1.1.0`, withdraws that version's approval. An id
//! without one takes the implementation off the interface's list, so no version stays approved, and
//! the rent of its place in the list goes to the authority.

use anchor_lang::prelude::*;
use anchor_lang::InstructionData;
use sdp_intents_builder::Build;

use super::build_approve_v1::{Approval, BuildApprovalV1Args};
use super::{version_args, BuildRegistryChangeV1};
use crate::document_id::DocumentId;
use crate::refusal::{finish, Refusal, Stop};
use crate::state::push_instruction;
use crate::text::{approved_text, output_text};

pub(crate) fn handler(ctx: &mut Context<BuildRegistryChangeV1>, args: BuildApprovalV1Args<'_>) -> Result<()> {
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

        output_text(build, &approved_text(&implementation, false, |_, approved| approved))?;
        let accounts = registry::accounts::UnapproveImplementation {
            authority: *authority,
            organization: *approval.organization.address(),
            interface_index: *approval.interface.address(),
            implementation_index: *approval.implementation.address(),
            recipient: *authority,
        };

        return push_instruction(build, &accounts, &registry::instruction::UnapproveImplementation {}.data());
    };

    let entry = implementation.live_entry(&version).map_err(|_| Refusal::VersionNotLive)?;

    if !(listed && entry.approved.get()) {
        return Err(Refusal::NotApproved.into());
    }

    let approved =
        approved_text(&implementation, true, |entry_version, approved| approved && *entry_version != version);
    output_text(build, &approved)?;
    let data = registry::instruction::UnapproveVersion { args: version_args(&version) }.data();

    push_instruction(build, &approval.version_accounts(authority), &data)
}
