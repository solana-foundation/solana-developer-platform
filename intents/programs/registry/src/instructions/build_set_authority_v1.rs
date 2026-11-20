//! `solana.org/sdp.registry.setAuthority`: an authority hands its role to another key. The role is
//! `update` or `approve` of a document, or `organization` of an organization, which the document
//! argument then names, such as `solana.org`. An index whose new authority is absent follows the
//! organization authority, and the message says so.

use anchor_lang::prelude::*;
use anchor_lang::InstructionData;
use sdp_intents_builder::Build;
use sdp_intents_spec::wire::DocumentKind;

use super::build_approve_v1::BuildRegistryChangeV1;
use crate::builder::accounts::{organization_address, push_instruction, require_authority, Located, Organization};
use crate::builder::document_id::{organization_name, DocumentId};
use crate::builder::refusal::{finish, Refusal, Stop};
use crate::builder::text::{address_text, authority_text, kind_text};

#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct BuildSetAuthorityV1Args<'a> {
    pub document: &'a [u8],
    pub role: &'a [u8],
    pub new_authority: Option<Address>,
    pub bumps: &'a [u8],
}

pub fn build_set_authority_v1(
    ctx: &mut Context<BuildRegistryChangeV1>,
    args: BuildSetAuthorityV1Args<'_>,
) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let header_size = <BuildRegistryChangeV1 as TryAccounts>::HEADER_SIZE;
    let mut build = Build::new(ctx.program_id, header_size, &remaining, args.bumps)?;
    let authority = ctx.accounts.authority.address();

    let built = match args.role {
        b"organization" => set_organization_authority(&mut build, authority, &args),
        b"update" => set_index_authority(&mut build, authority, &args, IndexRole::Update),
        b"approve" => set_index_authority(&mut build, authority, &args, IndexRole::Approve),
        _ => Err(Refusal::BadRole.into()),
    };

    finish(built, build)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum IndexRole {
    Update,
    Approve,
}

fn set_organization_authority(
    build: &mut Build<'_>,
    authority: &Address,
    args: &BuildSetAuthorityV1Args<'_>,
) -> core::result::Result<(), Stop> {
    let name = organization_name(args.document)?;
    let new_authority = args.new_authority.ok_or(Refusal::NoNewAuthority)?;
    let address = organization_address(build, name.as_bytes())?;
    let Some(views) = build.require_accounts(&[address])? else { return Ok(()) };

    let organization = Organization::read(views.first().ok_or(Refusal::NoOrganization)?)?;
    let previous = organization.authority()?;
    require_authority(previous == *authority)?;

    build.output_bytes(b"organization")?;
    build.output_bytes(address_text(&previous).as_bytes())?;
    build.output_bytes(address_text(&new_authority).as_bytes())?;
    let accounts = crate::accounts::SetOrganizationAuthority { organization: address, authority: *authority };

    push_instruction(build, &accounts, &crate::instruction::SetOrganizationAuthority { new_authority }.data())
}

fn set_index_authority(
    build: &mut Build<'_>,
    authority: &Address,
    args: &BuildSetAuthorityV1Args<'_>,
    role: IndexRole,
) -> core::result::Result<(), Stop> {
    let id = DocumentId::unversioned(args.document)?;
    let Some(located) = Located::find(build, &id)? else { return Ok(()) };

    let header = located.index.index()?.header;
    let stored = match role {
        IndexRole::Update => header.update_authority,
        IndexRole::Approve if located.kind == DocumentKind::Interface => header.approve_authority,
        IndexRole::Approve => return Err(Refusal::WrongKind.into()),
    };
    require_authority(located.organization.authorizes(&stored, authority)?)?;

    let new_authority = args.new_authority.unwrap_or_default();
    build.output_bytes(kind_text(located.kind).as_bytes())?;
    build.output_bytes(authority_text(&stored, &located.organization)?.as_bytes())?;
    build.output_bytes(authority_text(&new_authority, &located.organization)?.as_bytes())?;

    let accounts = crate::accounts::UpdateAuthorityChange {
        authority: *authority,
        organization: *located.organization.address(),
        index: *located.index.address(),
    };

    match role {
        IndexRole::Update => {
            let data = crate::instruction::SetUpdateAuthority { new_authority }.data();
            push_instruction(build, &accounts, &data)
        }
        IndexRole::Approve => {
            let accounts = crate::accounts::ApproveAuthorityChange {
                authority: accounts.authority,
                organization: accounts.organization,
                index: accounts.index,
            };
            let data = crate::instruction::SetApproveAuthority { new_authority }.data();
            push_instruction(build, &accounts, &data)
        }
    }
}
