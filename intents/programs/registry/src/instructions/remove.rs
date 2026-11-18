use anchor_lang::prelude::*;

use super::VersionArgs;
use crate::error::RegistryError;
use crate::state::index::{self, Index, IndexAccount};
use crate::state::organization::OrganizationV1;
use crate::state::wire::SemverV1;
use crate::state::{close, spec_address, stored_version, version};

/// Revokes a version: closes its account, which returns its rent to `recipient`, and marks its entry
/// in the index removed. The entry stays, so the version cannot be published again. The head
/// version stays until the head moves. The version account's kind follows the index, so it stays
/// unchecked and a constraint reads it by that kind.
#[derive(Accounts)]
// Anchor's exit hook binds the argument and does not read it. The underscore keeps that from a
// warning.
#[instruction(_args: VersionArgs)]
pub struct Remove {
    #[account(
        constraint = organization.authorizes(&index.header()?.update_authority, authority.address())
            @ RegistryError::WrongAuthority
    )]
    pub authority: Signer,
    #[account(address = index.header()?.organization @ RegistryError::WrongAccount)]
    pub organization: Account<OrganizationV1>,
    #[account(mut, constraint = removable(&index, &_args.semver())? @ RegistryError::RemovesHead)]
    pub index: IndexAccount,
    #[account(mut, constraint = holds_version(&index, &version, &_args.semver())? @ RegistryError::WrongDocumentId)]
    pub version: UncheckedAccount,
    #[account(mut)]
    pub recipient: UncheckedAccount,
}

pub fn remove(ctx: &mut Context<Remove>, args: VersionArgs) -> Result<()> {
    let accounts = &ctx.accounts;
    let position =
        Index::parse(&accounts.index.data()?)?.find(&args.semver()).map_err(|_| RegistryError::VersionNotPublished)?;

    let mut index_view = *accounts.index.account();
    let mut version_view = *accounts.version.account();
    let mut recipient = *accounts.recipient.account();
    index::mark_removed(&mut index_view, position)?;

    close(&mut version_view, &mut recipient)
}

/// A version is removable when it is live and is not the head.
fn removable(index: &IndexAccount, version: &SemverV1) -> Result<bool> {
    let data = index.data()?;
    let index = Index::parse(&data)?;
    index.live_entry(version)?;

    Ok(!(index.header.has_head.get() && index.header.head == *version))
}

/// The version account holds the document of `version`, of the index's kind and id.
fn holds_version(index: &IndexAccount, account: &UncheckedAccount, version: &SemverV1) -> Result<bool> {
    let header = index.header()?;
    let kind = index.kind()?;
    let data = version::load(account, kind)?;
    let id = version::document_id(kind, version::document(&data)?)?;

    Ok(id.publisher == spec_address(&header.organization)
        && id.name_hash == header.name_hash
        && stored_version(&id.version) == *version)
}
