//! `solana.org/sdp.registry.setHead`: the update authority makes a published version the head of its
//! document. The message names the head that it replaces.

use anchor_lang::prelude::*;
use anchor_lang::InstructionData;
use sdp_intents_builder::Build;

use super::build_approve_v1::BuildRegistryChangeV1;
use crate::builder::accounts::{push_instruction, Located};
use crate::builder::document_id::DocumentId;
use crate::builder::refusal::{finish, Refusal, Stop};
use crate::builder::text::{kind_text, version_text};
use crate::builder::version_args;

/// A change to one version, such as `solana.org/bpf.program.upgrade@1.1.0`.
#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct BuildVersionChangeV1Args<'a> {
    pub document: &'a [u8],
    pub bumps: &'a [u8],
}

pub fn build_set_head_v1(ctx: &mut Context<BuildRegistryChangeV1>, args: BuildVersionChangeV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let header_size = <BuildRegistryChangeV1 as TryAccounts>::HEADER_SIZE;
    let mut build = Build::new(ctx.program_id, header_size, &remaining, args.bumps)?;

    finish(set_head(&mut build, ctx.accounts.authority.address(), args.document), build)
}

fn set_head(build: &mut Build<'_>, authority: &Address, document: &[u8]) -> core::result::Result<(), Stop> {
    let (id, version) = DocumentId::versioned(document)?;
    let Some(located) = Located::find(build, &id)? else { return Ok(()) };
    located.require_update_authority(authority)?;

    let index = located.index.index()?;
    index.live_entry(&version).map_err(|_| Refusal::VersionNotLive)?;
    let previous = match index.header.has_head.get() {
        true => version_text(&index.header.head),
        false => "none".into(),
    };

    build.output_bytes(kind_text(located.kind).as_bytes())?;
    build.output_bytes(previous.as_bytes())?;
    let accounts = crate::accounts::UpdateAuthorityChange {
        authority: *authority,
        organization: *located.organization.address(),
        index: *located.index.address(),
    };

    push_instruction(build, &accounts, &crate::instruction::SetHead { args: version_args(&version) }.data())
}
