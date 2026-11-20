//! `solana.org/sdp.registry.deprecate` and `solana.org/sdp.registry.undeprecate`: the update authority marks
//! a document deprecated, with an optional replacement and end of life, or clears the mark. A
//! deprecated document still plans, and readers warn its callers. The replacement is a document of
//! the same kind, and for an implementation, of the same interface.

use crate::SetDeprecationArgs;
use anchor_lang::prelude::*;
use anchor_lang::InstructionData;
use sdp_intents_builder::Build;
use sdp_intents_render::utc_time;

use super::build_approve_v1::BuildRegistryChangeV1;
use crate::builder::accounts::{index_address, organization_address, push_instruction, IndexAccount, Located};
use crate::builder::document_id::DocumentId;
use crate::builder::refusal::{finish, Refusal, Stop};
use crate::builder::text::kind_text;

/// `deprecated` is a literal of each implementation. Clearing the mark ignores the replacement
/// and the end of life.
#[derive(AnchorSerialize, AnchorDeserialize, IdlType)]
pub struct BuildSetDeprecationV1Args<'a> {
    pub document: &'a [u8],
    pub deprecated: bool,
    pub replacement: Option<&'a [u8]>,
    /// Unix seconds.
    pub end_of_life: Option<u64>,
    pub bumps: &'a [u8],
}

pub fn build_set_deprecation_v1(
    ctx: &mut Context<BuildRegistryChangeV1>,
    args: BuildSetDeprecationV1Args<'_>,
) -> Result<()> {
    let remaining = ctx.remaining_accounts();
    let header_size = <BuildRegistryChangeV1 as TryAccounts>::HEADER_SIZE;
    let mut build = Build::new(ctx.program_id, header_size, &remaining, args.bumps)?;

    finish(set_deprecation(&mut build, ctx.accounts.authority.address(), &args), build)
}

fn set_deprecation(
    build: &mut Build<'_>,
    authority: &Address,
    args: &BuildSetDeprecationV1Args<'_>,
) -> core::result::Result<(), Stop> {
    let id = DocumentId::unversioned(args.document)?;
    let Some(located) = Located::find(build, &id)? else { return Ok(()) };
    located.require_update_authority(authority)?;

    let replacement = match args.replacement.filter(|_| args.deprecated) {
        Some(text) => match replacement_index(build, &located, text)? {
            Some(replacement) => Some(replacement),
            None => return Ok(()),
        },
        None => None,
    };

    build.output_bytes(kind_text(located.kind).as_bytes())?;

    if args.deprecated {
        let end_of_life = args.end_of_life.filter(|seconds| *seconds != 0).map(utc_time);
        build.output_bytes(end_of_life.as_deref().unwrap_or("none").as_bytes())?;
    }

    let accounts = crate::accounts::SetDeprecation {
        authority: *authority,
        organization: *located.organization.address(),
        index: *located.index.address(),
        replacement,
    };
    let deprecation = SetDeprecationArgs { deprecated: args.deprecated, end_of_life: args.end_of_life.unwrap_or(0) };

    push_instruction(build, &accounts, &crate::instruction::SetDeprecation { args: deprecation }.data())
}

/// The replacement's index, of the located document's kind. `None` when the round asks for it.
fn replacement_index(
    build: &mut Build<'_>,
    located: &Located<'_>,
    text: &[u8],
) -> core::result::Result<Option<Address>, Stop> {
    let id = DocumentId::unversioned(text)?;
    let organization = organization_address(build, id.organization)?;
    let address = index_address(build, located.kind, &organization, &id.name_hash())?;
    let Some(views) = build.require_accounts(&[address])? else { return Ok(None) };

    let replacement = views.first().and_then(IndexAccount::read).ok_or(Refusal::WrongReplacement)?;
    let same_interface = replacement.index()?.header.interface == located.index.index()?.header.interface;

    match same_interface && replacement.address() != located.index.address() {
        true => Ok(Some(address)),
        false => Err(Refusal::WrongReplacement.into()),
    }
}
