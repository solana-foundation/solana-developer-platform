//! `solana.org/sdp.registry.setApprovalPolicy`: the interface's approve authority sets whether a new
//! version of an approved implementation is approved when it is published. The policy applies only
//! to versions published later. The message names the policy that it replaces.

use anchor_lang::prelude::*;
use anchor_lang::InstructionData;
use sdp_intents_builder::Build;
use sdp_intents_spec::wire::DocumentKind;

use super::build_approve_v1::BuildRegistryChangeV1;
use crate::builder::accounts::{
    index_address, organization_address, push_instruction, require_authority, IndexAccount, Organization,
};
use crate::builder::document_id::DocumentId;
use crate::builder::refusal::{finish, Refusal, Stop};
use crate::builder::text::policy_text;

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct BuildSetApprovalPolicyV1Args<'a> {
    pub interface: &'a [u8],
    pub approve_new_versions: bool,
    pub bumps: &'a [u8],
}

pub fn build_set_approval_policy_v1(
    ctx: &mut Context<BuildRegistryChangeV1>,
    args: BuildSetApprovalPolicyV1Args<'_>,
) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let header_size = <BuildRegistryChangeV1 as TryAccounts>::HEADER_SIZE;
    let mut build = Build::new(ctx.program_id, header_size, &remaining, args.bumps)?;

    finish(set_policy(&mut build, ctx.accounts.authority.address(), &args), build)
}

fn set_policy(
    build: &mut Build<'_>,
    authority: &Address,
    args: &BuildSetApprovalPolicyV1Args<'_>,
) -> core::result::Result<(), Stop> {
    let id = DocumentId::unversioned(args.interface)?;
    let organization = organization_address(build, id.organization)?;
    let interface = index_address(build, DocumentKind::Interface, &organization, &id.name_hash())?;
    let Some(views) = build.require_accounts(&[organization, interface])? else { return Ok(()) };

    let [organization_view, interface_view] = views else { return Err(Refusal::NoDocument.into()) };
    let organization = Organization::read(organization_view)?;
    let index = IndexAccount::read(interface_view).ok_or(Refusal::NoDocument)?;
    let header = index.index()?.header;
    require_authority(organization.authorizes(&header.approve_authority, authority)?)?;

    build.output_bytes(policy_text(args.approve_new_versions).as_bytes())?;
    build.output_bytes(policy_text(header.approve_new_versions.get()).as_bytes())?;
    let accounts = crate::accounts::ApproveAuthorityChange {
        authority: *authority,
        organization: *organization.address(),
        index: *index.address(),
    };
    let data = crate::instruction::SetApprovalPolicy { approve_new_versions: args.approve_new_versions }.data();

    push_instruction(build, &accounts, &data)
}
