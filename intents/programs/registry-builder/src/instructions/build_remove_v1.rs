//! `solana.org/registry-remove`: the update authority revokes a version. The registry closes the
//! version's account, so the version no longer plans, and keeps its entry, so the version cannot be
//! published again. The rent goes to the authority.

use anchor_lang::prelude::*;
use anchor_lang::InstructionData;
use sdp_intents_builder::Build;

use super::{version_args, BuildRegistryChangeV1, BuildVersionChangeV1Args};
use crate::document_id::DocumentId;
use crate::refusal::{finish, Refusal, Stop};
use crate::state::{push_instruction, version_address, Located};
use crate::text::{kind_text, output_text};

pub(crate) fn handler(ctx: &mut Context<BuildRegistryChangeV1>, args: BuildVersionChangeV1Args<'_>) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let header_size = <BuildRegistryChangeV1 as TryAccounts>::HEADER_SIZE;
    let mut build = Build::new(ctx.program_id, header_size, &remaining, args.bumps)?;

    finish(remove(&mut build, ctx.accounts.authority.address(), args.document), build)
}

fn remove(build: &mut Build<'_>, authority: &Address, document: &[u8]) -> core::result::Result<(), Stop> {
    let (id, version) = DocumentId::versioned(document)?;
    let Some(located) = Located::find(build, &id)? else { return Ok(()) };
    located.require_update_authority(authority)?;

    let index = located.index.index()?;
    index.live_entry(&version).map_err(|_| Refusal::VersionNotLive)?;

    if index.header.has_head.get() && index.header.head == version {
        return Err(Refusal::RemovesHead.into());
    }

    let version_account =
        version_address(build, located.kind, located.organization.address(), &id.name_hash(), &version)?;
    output_text(build, kind_text(located.kind))?;
    let accounts = registry::accounts::Remove {
        authority: *authority,
        organization: *located.organization.address(),
        index: *located.index.address(),
        version: version_account,
        recipient: *authority,
    };

    push_instruction(build, &accounts, &registry::instruction::Remove { args: version_args(&version) }.data())
}
