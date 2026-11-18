//! `solana.org/registry-set-head`: the update authority makes a published version the head of its
//! document. The message names the head that it replaces.

use anchor_lang::prelude::*;
use anchor_lang::InstructionData;
use sdp_intents_builder::Build;

use super::{version_args, BuildRegistryChangeV1, BuildVersionChangeV1Args};
use crate::document_id::DocumentId;
use crate::refusal::{finish, Refusal, Stop};
use crate::state::{push_instruction, Located};
use crate::text::{kind_text, output_text, version_text};

pub(crate) fn handler(ctx: &mut Context<BuildRegistryChangeV1>, args: BuildVersionChangeV1Args<'_>) -> Result<()> {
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

    output_text(build, kind_text(located.kind))?;
    output_text(build, &previous)?;
    let accounts = registry::accounts::UpdateAuthorityChange {
        authority: *authority,
        organization: *located.organization.address(),
        index: *located.index.address(),
    };

    push_instruction(build, &accounts, &registry::instruction::SetHead { args: version_args(&version) }.data())
}
